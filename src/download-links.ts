const key = "nearly.download.followDirectorySymlinks";

export function followDirectoryDownloadLinks() {
  return localStorage.getItem(key) === "true";
}

export function setFollowDirectoryDownloadLinks(enabled: boolean) {
  localStorage.setItem(key, String(enabled));
}
