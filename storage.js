/**
 * Vault PDF Portal — Permanent Cloud Binary Storage (Cloudflare R2 / AWS S3)
 *
 * Stores PDF binaries durably in Cloudflare R2 or AWS S3 while using Render's
 * local filesystem as a fast read-through cache. Automatically hydrates missing
 * files from cloud storage after ephemeral container restarts or redeploys.
 */

const fs = require('fs');
const path = require('path');

let S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command, CopyObjectCommand;
try {
  ({
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand,
    ListObjectsV2Command,
    CopyObjectCommand
  } = require('@aws-sdk/client-s3'));
} catch (_) {
  // Handled gracefully if SDK is not installed yet
}

function getConfig() {
  const bucket = (process.env.R2_BUCKET_NAME || process.env.S3_BUCKET || process.env.AWS_S3_BUCKET || '').trim();
  const accountId = (process.env.R2_ACCOUNT_ID || '').trim();
  const rawEndpoint = (process.env.S3_ENDPOINT || process.env.R2_ENDPOINT || '').trim();
  const endpoint = rawEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const region = (process.env.S3_REGION || process.env.AWS_REGION || (endpoint ? 'auto' : 'us-east-1')).trim();

  const configured = Boolean(S3Client && bucket && accessKeyId && secretAccessKey);
  const provider = !configured
    ? 'Local Disk Only'
    : (endpoint.includes('r2.cloudflarestorage.com') || accountId ? 'Cloudflare R2' : (endpoint ? 'S3-Compatible Object Storage' : 'AWS S3'));

  return { bucket, endpoint, region, accessKeyId, secretAccessKey, configured, provider };
}

let cachedClient = null;
let cachedSignature = '';

function getClient() {
  const cfg = getConfig();
  if (!cfg.configured) return { client: null, cfg };

  const sig = `${cfg.bucket}|${cfg.endpoint}|${cfg.region}|${cfg.accessKeyId}`;
  if (cachedClient && cachedSignature === sig) {
    return { client: cachedClient, cfg };
  }

  const clientOptions = {
    region: cfg.region,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey
    }
  };
  if (cfg.endpoint) {
    clientOptions.endpoint = cfg.endpoint;
    clientOptions.forcePathStyle = true;
  }

  cachedClient = new S3Client(clientOptions);
  cachedSignature = sig;
  return { client: cachedClient, cfg };
}

function getStorageStatus() {
  const cfg = getConfig();
  return {
    configured: cfg.configured,
    provider: cfg.provider,
    bucket: cfg.configured ? cfg.bucket : null
  };
}

async function uploadPdf(key, filePathOrBuffer) {
  const { client, cfg } = getClient();
  if (!client || !key) return false;

  try {
    const body = Buffer.isBuffer(filePathOrBuffer)
      ? filePathOrBuffer
      : fs.readFileSync(filePathOrBuffer);

    await client.send(new PutObjectCommand({
      Bucket: cfg.bucket,
      Key: key,
      Body: body,
      ContentType: 'application/pdf'
    }));
    return true;
  } catch (err) {
    console.error(`[Cloud Storage] Upload failed for "${key}":`, err.message);
    return false;
  }
}

async function downloadPdfIfMissing(key, localPath) {
  if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
    return true;
  }

  const { client, cfg } = getClient();
  if (!client || !key || !localPath) return false;

  try {
    const res = await client.send(new GetObjectCommand({
      Bucket: cfg.bucket,
      Key: key
    }));
    if (!res || !res.Body) return false;

    const chunks = [];
    for await (const chunk of res.Body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, buffer);
    return true;
  } catch (err) {
    if (err?.name !== 'NoSuchKey' && err?.$metadata?.httpStatusCode !== 404) {
      console.error(`[Cloud Storage] Hydrate failed for "${key}":`, err.message);
    }
    return false;
  }
}

async function deletePdf(key) {
  const { client, cfg } = getClient();
  if (!client || !key) return false;

  try {
    await client.send(new DeleteObjectCommand({
      Bucket: cfg.bucket,
      Key: key
    }));
    return true;
  } catch (err) {
    console.error(`[Cloud Storage] Delete failed for "${key}":`, err.message);
    return false;
  }
}

async function movePdf(oldKey, newKey) {
  const { client, cfg } = getClient();
  if (!client || !oldKey || !newKey || oldKey === newKey) return false;

  try {
    await client.send(new CopyObjectCommand({
      Bucket: cfg.bucket,
      CopySource: `${cfg.bucket}/${encodeURIComponent(oldKey).replace(/%2F/g, '/')}`,
      Key: newKey,
      ContentType: 'application/pdf'
    }));
    await deletePdf(oldKey);
    return true;
  } catch (err) {
    console.error(`[Cloud Storage] Move failed (${oldKey} -> ${newKey}):`, err.message);
    return false;
  }
}

async function syncPublicPdfsToDisk(uploadsDir) {
  const { client, cfg } = getClient();
  if (!client || !uploadsDir) return 0;

  let restored = 0;
  try {
    fs.mkdirSync(uploadsDir, { recursive: true });
    let continuationToken = undefined;
    do {
      const listRes = await client.send(new ListObjectsV2Command({
        Bucket: cfg.bucket,
        Prefix: 'public/',
        ContinuationToken: continuationToken
      }));

      for (const obj of (listRes.Contents || [])) {
        if (!obj.Key || !obj.Key.endsWith('.pdf')) continue;
        const filename = path.basename(obj.Key);
        const localPath = path.join(uploadsDir, filename);
        if (!fs.existsSync(localPath)) {
          const ok = await downloadPdfIfMissing(obj.Key, localPath);
          if (ok) restored++;
        }
      }
      continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
    } while (continuationToken);

    if (restored > 0) {
      console.log(`  ☁️  Restored ${restored} public PDF(s) from ${cfg.provider} (${cfg.bucket}).`);
    }
  } catch (err) {
    console.warn('[Cloud Storage] Startup public PDF sync warning:', err.message);
  }
  return restored;
}

module.exports = {
  getStorageStatus,
  uploadPdf,
  downloadPdfIfMissing,
  deletePdf,
  movePdf,
  syncPublicPdfsToDisk
};
