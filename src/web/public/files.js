// File chips on chat messages: URL building and labels (pure, so node --test can import it).
export const isImage = (name) => /\.(png|jpe?g|gif|webp)$/i.test(name);

export const fileUrl = (threadId, msgId, n) =>
  '/api/file/' + encodeURIComponent(threadId) + '/' + encodeURIComponent(msgId) + '/' + n;

const ICONS = { pdf: '📕', zip: '🗜', gz: '🗜', mp4: '🎞', csv: '📊', json: '🧾' };

export function sizeLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

/** { label, download }: the chip text and the forced-download URL of a non-image file. */
export function fileChip(file, url) {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name);
  const size = sizeLabel(file.size);
  return {
    label: (ICONS[ext ? ext[1].toLowerCase() : ''] || '📄') + ' ' + file.name + (size ? ' · ' + size : ''),
    download: url + '?dl=1',
  };
}
