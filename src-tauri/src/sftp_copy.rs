//! Same-session copy: server-side copy-data when advertised, otherwise a
//! bounded READ/WRITE pipeline. No shell, temporary local file or extra login.
use super::*;
use futures_util::{stream::FuturesUnordered, StreamExt};

const CHUNK: u64 = 32 * 1024;
const WINDOW: usize = 32;
// Keep the interoperable 32KiB READ/WRITE size, but allow 1MiB of payload
// across 32 independent requests. Only one request per slot is outstanding.
// copy-data carries no payload: 4MiB reduces round trips without asking a
// server to finish an unbounded copy within the session's 15-second deadline.
// Cancellation waits for admitted requests to settle, never abandons a WRITE
// ACK, and never retries a timed-out chunk (its remote outcome is uncertain).
const SERVER_CHUNK: u64 = 4 * 1024 * 1024;

struct Transfer {
    end: u64,
    wrote: bool,
    eof: bool,
}

async fn sliding<'a, F, Fut>(
    start: u64, size: Option<u64>, chunk: u64, stop: &AtomicBool, halted: &'a AtomicBool, transfer: F,
) -> Result<(), String>
where
    F: Fn(u64, u64, &'a AtomicBool) -> Fut,
    Fut: std::future::Future<Output = Result<Transfer, String>>,
{
    // The size is only a scheduling hint. A group of four small copies
    // must not exceed the same aggregate window when server limits are small.
    let slots = size.map_or(WINDOW, |size| size.div_ceil(CHUNK).clamp(1, WINDOW as u64) as usize);
    let mut pending = FuturesUnordered::new();
    let mut next = start;
    let mut eof: Option<u64> = None;
    let mut written = start;
    let mut failure = None;
    loop {
        if failure.is_none() {
            if let Err(error) = crate::file_ops::check(stop) {
                failure = Some(error);
                halted.store(true, Ordering::Relaxed);
            }
        }
        while failure.is_none() && eof.is_none() && next < u64::MAX && pending.len() < slots {
            let end = next.saturating_add(chunk);
            pending.push(transfer(next, end, halted));
            next = end;
        }
        let Some(result) = pending.next().await else { break; };
        match result {
            Ok(result) => {
                if result.wrote { written = written.max(result.end); }
                if result.eof { eof = Some(eof.map_or(result.end, |end| end.min(result.end))); }
            }
            Err(error) => {
                if failure.is_none() { failure = Some(error); }
                // Outstanding WRITE ACKs still count, but don't issue new work.
                halted.store(true, Ordering::Relaxed);
            }
        }
    }
    if let Some(error) = failure { return Err(error); }
    // If mutation during parallel reads produced data after an earlier EOF,
    // never publish that sparse/inconsistent result as a successful copy.
    if eof.is_none_or(|end| end < written) {
        return Err("Remote copy could not reach a consistent end of file; partial target retained".into());
    }
    Ok(())
}

fn copy_request(input: &[u8], output: &[u8], offset: u64, length: u64) -> Vec<u8> {
    let mut data = Vec::with_capacity(input.len() + output.len() + 32);
    data.extend_from_slice(&(input.len() as u32).to_be_bytes());
    data.extend_from_slice(input);
    data.extend_from_slice(&offset.to_be_bytes());
    data.extend_from_slice(&length.to_be_bytes());
    data.extend_from_slice(&(output.len() as u32).to_be_bytes());
    data.extend_from_slice(output);
    data.extend_from_slice(&offset.to_be_bytes());
    data
}

// Account for length/type/id, handle string, offset and data length. The
// conservative packet bound includes the four-byte SFTP frame length too.
fn relay_chunk(read: Option<u64>, write: Option<u64>, packet: Option<u64>, input: usize, output: usize) -> Result<u64, String> {
    let mut chunk = CHUNK;
    for maximum in [read, write].into_iter().flatten().filter(|v| *v > 0) { chunk = chunk.min(maximum); }
    if let Some(maximum) = packet.filter(|v| *v > 0) {
        if maximum < 25 + input as u64 { return Err("Remote packet limit cannot hold a READ request".into()); }
        let payload = maximum.saturating_sub(25 + output as u64);
        chunk = chunk.min(payload);
    }
    if chunk == 0 { return Err("Remote packet limit cannot hold copy data".into()); }
    Ok(chunk)
}

pub(super) async fn contents(
    s: &Connection, input: &[u8], output: &[u8], size: Option<u64>,
    stop: &AtomicBool, progress: Option<&crate::operation_progress::Progress>,
) -> Result<(), String> {
    let mut offset = 0;
    // If length is unknown, use bounded relay rather than asking the server
    // to finish an arbitrarily large copy before the request timeout.
    if let Some(estimate) = size.filter(|_|s.copy_data.load(Ordering::Relaxed)) {
        loop {
            crate::file_ops::check(stop)?;
            let remaining=estimate-offset;
            let length=if remaining>SERVER_CHUNK {SERVER_CHUNK} else {0};
            match s.raw.extended("copy-data", copy_request(input, output, offset, length)).await {
                Ok(Packet::Status(status)) if status.status_code == StatusCode::Ok => {
                    if length==0 {
                        // Standard copy-data length zero copies to actual EOF.
                        // Its status contains no byte count, so use the estimate for UI only.
                        if let Some(p) = progress { p.bytes(remaining); }
                        return Ok(());
                    }
                    offset+=length;
                    if let Some(p) = progress { p.bytes(length); }
                }
                Ok(Packet::Status(status)) if status.status_code == StatusCode::OpUnsupported && offset == 0 => {
                    s.copy_data.store(false, Ordering::Relaxed);
                    break;
                }
                Ok(Packet::Status(status)) if status.status_code == StatusCode::Eof && length>0 => {
                    // The range was definitively short, possibly with a partial
                    // write. Clear only that range on our exclusive open handle,
                    // then copy the real tail without relying on the size hint.
                    crate::file_ops::check(stop)?;
                    s.raw.fsetstat(output.to_vec(),FileAttributes{size:Some(offset),..FileAttributes::empty()}).await
                        .map_err(|_|"Remote copy could not reset the incomplete range; partial target retained")?;
                    break;
                }
                _ => return Err("Remote server-side copy failed or outcome uncertain; partial target retained; source not removed".into()),
            }
        }
    }
    let chunk = relay_chunk(s.server_max_read, s.server_max_write, s.server_max_packet, input.len(), output.len())?;
    let halted = AtomicBool::new(false);
    sliding(offset, size.map(|size| size.saturating_sub(offset)), chunk, stop, &halted, |start, limit, halted| async move {
        let check = || {
            crate::file_ops::check(stop)?;
            if halted.load(Ordering::Relaxed) {
                return Err("Remote copy stopped after sibling failure; partial target retained".to_owned());
            }
            Ok(())
        };
        let mut at = start;
        while at < limit {
            check()?;
            let data = match s.raw.read(input.to_vec(), at, (limit-at) as u32).await {
                Ok(data)=>data.data,
                Err(SftpError::Status(status)) if status.status_code==StatusCode::Eof=>
                    return Ok(Transfer{end:at,wrote:at>start,eof:true}),
                Err(_)=>return Err("Remote copy read failed; partial target retained".into()),
            };
            // Short reads are legal; repeat at the next offset. Empty or
            // oversized DATA cannot advance this request safely.
            if data.is_empty() || data.len() as u64 > limit-at {
                return Err("Remote server sent invalid copy data; partial target retained".into());
            }
            let length = data.len() as u64;
            check()?;
            s.raw.write(output.to_vec(), at, data).await
                .map_err(|_| "Remote copy write failed or outcome uncertain; partial target retained")?;
            at += length;
            if let Some(p) = progress { p.bytes(length); }
        }
        Ok(Transfer{end:at,wrote:true,eof:false})
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn relay_respects_read_write_and_packet_limits() {
        assert_eq!(relay_chunk(None, None, None, 4, 4).unwrap(), CHUNK);
        assert_eq!(relay_chunk(Some(0), Some(0), Some(0), 4, 4).unwrap(), CHUNK);
        assert_eq!(relay_chunk(Some(4096), Some(8192), None, 4, 4).unwrap(), 4096);
        assert_eq!(relay_chunk(Some(8192), Some(4096), None, 4, 4).unwrap(), 4096);
        assert_eq!(relay_chunk(None, None, Some(1024), 4, 8).unwrap(), 991);
        assert!(relay_chunk(None, None, Some(28), 4, 4).is_err());
        assert!(relay_chunk(None, None, Some(29), 4, 4).is_err());
    }

    #[tokio::test]
    async fn sliding_refills_without_waiting_for_slow_first_slot() {
        let stop = AtomicBool::new(false);
        let halted = AtomicBool::new(false);
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let completed = AtomicUsize::new(0);
        let release = tokio::sync::Notify::new();
        let run = sliding(0, Some(CHUNK * (WINDOW as u64 + 1)), CHUNK, &stop, &halted, |start, end, _| {
            let (active, peak, completed, release) = (&active, &peak, &completed, &release);
            async move {
                assert_eq!(end-start, CHUNK);
                let count = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(count, Ordering::SeqCst);
                if start == 0 { release.notified().await; }
                else {
                    tokio::task::yield_now().await;
                    if start == CHUNK * WINDOW as u64 { release.notify_one(); }
                }
                active.fetch_sub(1, Ordering::SeqCst);
                let eof=start>=CHUNK*(WINDOW as u64+1);
                if !eof {completed.fetch_add(1, Ordering::SeqCst);}
                Ok(Transfer{end:if eof {start}else{end},wrote:!eof,eof})
            }
        });
        tokio::time::timeout(Duration::from_secs(2), run).await.unwrap().unwrap();
        assert_eq!(completed.load(Ordering::SeqCst), WINDOW + 1);
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert!(peak.load(Ordering::SeqCst) <= WINDOW);
    }

    #[tokio::test]
    async fn sliding_failure_drains_acknowledgements_without_admitting_more() {
        let stop = AtomicBool::new(false);
        let halted = AtomicBool::new(false);
        let admitted = AtomicUsize::new(0);
        let acknowledged = AtomicUsize::new(0);
        let result = sliding(0, Some(CHUNK * (WINDOW as u64 + 10)), CHUNK, &stop, &halted, |start, end, halted| {
            admitted.fetch_add(1, Ordering::SeqCst);
            let acknowledged = &acknowledged;
            async move {
                if start == 0 { return Err("failed write".to_owned()); }
                tokio::task::yield_now().await;
                assert!(halted.load(Ordering::Relaxed));
                // Model already admitted WRITE ACKs, not new writes.
                acknowledged.fetch_add(1, Ordering::SeqCst);
                Ok(Transfer{end,wrote:true,eof:false})
            }
        }).await;
        assert_eq!(result.unwrap_err(), "failed write");
        assert_eq!(admitted.load(Ordering::SeqCst), WINDOW);
        assert_eq!(acknowledged.load(Ordering::SeqCst), WINDOW - 1);
    }

    #[tokio::test]
    async fn sliding_pre_cancelled_admits_nothing() {
        let stop = AtomicBool::new(true);
        let halted = AtomicBool::new(false);
        assert!(sliding(0, Some(CHUNK), CHUNK, &stop, &halted, |_, _, _| async {
            panic!("cancelled copy must not admit work");
            #[allow(unreachable_code)] Ok(Transfer{end:0,wrote:false,eof:true})
        }).await.is_err());
    }
}