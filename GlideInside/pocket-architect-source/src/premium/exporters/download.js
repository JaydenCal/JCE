// Browser download helper: starts at once and leaves a "Download again" link (download-again.js).
import { startDownload } from '../download-again.js';

export function downloadBlob(blob, filename) {
  startDownload(blob, filename);
}

export default downloadBlob;
