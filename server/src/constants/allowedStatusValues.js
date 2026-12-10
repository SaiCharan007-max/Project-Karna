// Every value written to uploads.status.
// initiated    - chunked upload created, no chunk received yet (chunks.repository createResumableUpload)
// in_progress  - normal upload streaming, or chunked upload receiving chunks
// assembling   - chunked upload being assembled; no new chunks accepted
// completed    - final file verified and stored
// failed       - upload cannot be recovered (normal upload recovery)
// storage_missing - completed file missing or corrupt (completed-upload audit)
const statusValues = [
  'initiated',
  'in_progress',
  'assembling',
  'completed',
  'failed',
  'storage_missing',
];
export default statusValues;
