const crypto = require('crypto');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const JSZip = require('jszip');

// Derive stable secrets across restarts from env vars so seals & bundles remain verifiable
function getSeedMaterial() {
  return (
    process.env.VAULT_SIGNING_SECRET ||
    process.env.ADMIN_SECRET ||
    process.env.MONGODB_URI ||
    'vault-pdf-portal-default-seed-2026'
  );
}

function getHmacKey() {
  return crypto.createHash('sha256').update('vault-hmac-seal-v1:' + getSeedMaterial()).digest();
}

// Deterministic Ed25519 keypair (or explicit PEM from env) for Verifiable Document Bundles
let cachedKeyPair = null;
function getEd25519KeyPair() {
  if (cachedKeyPair) return cachedKeyPair;

  if (process.env.VAULT_ED25519_PRIVATE_KEY && process.env.VAULT_ED25519_PUBLIC_KEY) {
    const privateKey = crypto.createPrivateKey(process.env.VAULT_ED25519_PRIVATE_KEY.replace(/\\n/g, '\n'));
    const publicKey = crypto.createPublicKey(process.env.VAULT_ED25519_PUBLIC_KEY.replace(/\\n/g, '\n'));
    cachedKeyPair = {
      privateKey,
      publicKey,
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' })
    };
    return cachedKeyPair;
  }

  const seed = crypto.createHash('sha256').update('vault-ed25519-v1:' + getSeedMaterial()).digest();
  // RFC 8410 PKCS#8 DER prefix for Ed25519 32-byte private seed
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const pkcs8Der = Buffer.concat([pkcs8Prefix, seed]);
  const privateKey = crypto.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);

  cachedKeyPair = {
    privateKey,
    publicKey,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' })
  };
  return cachedKeyPair;
}

function sha256Hex(bufferOrString) {
  return crypto.createHash('sha256').update(bufferOrString).digest('hex');
}

function signSealPayload(payload) {
  return crypto.createHmac('sha256', getHmacKey()).update(payload).digest('hex');
}

/**
 * Embeds a visible forensic watermark + cryptographic HMAC-SHA256 seal into PDF bytes.
 * Returns { buffer, watermarked, seal }.
 */
async function sealAndWatermarkPdf(pdfBuffer, meta = {}) {
  const originalSha256 = sha256Hex(pdfBuffer);
  const sealId = 'SEAL-' + crypto.randomBytes(6).toString('hex').toUpperCase();
  const timestamp = meta.timestamp || new Date().toISOString();
  const ip = String(meta.ip || '0.0.0.0').replace(/[:|]/g, '_');
  const lat = meta.lat != null ? String(meta.lat) : 'N/A';
  const lon = meta.lon != null ? String(meta.lon) : 'N/A';

  const canonicalPayload = `${sealId}|${originalSha256}|${timestamp}|${ip}|${lat},${lon}`;
  const hmacSignature = signSealPayload(canonicalPayload);
  const sealPayloadObj = {
    v: 1,
    sealId,
    originalSha256,
    timestamp,
    ip,
    gps: `${lat},${lon}`,
    hmac: hmacSignature
  };
  const keywordToken = 'VAULT_SEAL_V1.' + Buffer.from(JSON.stringify(sealPayloadObj), 'utf-8').toString('base64url');

  try {
    const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const pages = pdfDoc.getPages();
    const diagText = `VAULT SEAL  •  ${sealId}  •  ${timestamp.slice(0, 19)}Z`;
    const footerText = `Vault Cryptographic Seal: ${sealId} | Orig SHA-256: ${originalSha256.slice(0, 16)}... | HMAC: ${hmacSignature.slice(0, 16)}... | IP: ${ip}`;

    for (const page of pages) {
      const { width, height } = page.getSize();
      const diagSize = Math.max(14, Math.min(28, width * 0.036));
      const textWidth = fontBold.widthOfTextAtSize(diagText, diagSize);

      page.drawText(diagText, {
        x: Math.max(24, (width - textWidth * 0.82) / 2),
        y: height * 0.44,
        size: diagSize,
        font: fontBold,
        color: rgb(0.32, 0.34, 0.42),
        opacity: 0.12,
        rotate: degrees(32)
      });

      page.drawText(footerText, {
        x: 18,
        y: 10,
        size: 6.8,
        font: fontRegular,
        color: rgb(0.28, 0.30, 0.38),
        opacity: 0.58
      });
    }

    const existingKeywords = pdfDoc.getKeywords();
    const keywordList = existingKeywords ? existingKeywords.split(',').map(s => s.trim()).filter(Boolean) : [];
    keywordList.push(keywordToken);
    pdfDoc.setKeywords(keywordList);
    pdfDoc.setProducer('Vault PDF Portal Cryptographic Notary');
    pdfDoc.setCreator('Vault Tamper-Evident Watermarker v1');

    const sealedBytes = await pdfDoc.save({ useObjectStreams: false });
    const sealedBuffer = Buffer.from(sealedBytes);
    const sealedSha256 = sha256Hex(sealedBuffer);

    return {
      buffer: sealedBuffer,
      watermarked: true,
      seal: {
        sealId,
        filename: meta.filename || 'document.pdf',
        originalName: meta.originalName || meta.filename || 'document.pdf',
        originalSha256,
        sealedSha256,
        hmacSignature,
        timestamp,
        ip,
        geo: { lat, lon },
        pageCount: pages.length
      }
    };
  } catch (err) {
    return {
      buffer: pdfBuffer,
      watermarked: false,
      error: err.message,
      seal: {
        sealId,
        filename: meta.filename || 'document.pdf',
        originalName: meta.originalName || meta.filename || 'document.pdf',
        originalSha256,
        sealedSha256: originalSha256,
        hmacSignature,
        timestamp,
        ip,
        geo: { lat, lon },
        pageCount: 0
      }
    };
  }
}

/**
 * Extracts and verifies any embedded VAULT_SEAL_V1 token from a PDF buffer.
 */
async function inspectPdfSeal(pdfBuffer) {
  const actualSha256 = sha256Hex(pdfBuffer);
  let embeddedSeal = null;

  try {
    const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
    const kw = pdfDoc.getKeywords() || '';
    const match = kw.match(/VAULT_SEAL_V1\.([A-Za-z0-9_-]+)/);
    if (match) {
      const parsed = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf-8'));
      const { sealId, originalSha256, timestamp, ip, gps, hmac } = parsed;
      const canonicalPayload = `${sealId}|${originalSha256}|${timestamp}|${ip}|${gps}`;
      const expectedHmac = signSealPayload(canonicalPayload);
      embeddedSeal = {
        sealId,
        originalSha256,
        timestamp,
        ip,
        gps,
        hmacSignature: hmac,
        hmacValid: expectedHmac === hmac
      };
    }
  } catch (_) {}

  return { actualSha256, embeddedSeal };
}

/**
 * Creates a Verifiable Document Bundle (.zip) containing:
 *  - <originalName>.pdf (watermarked & sealed)
 *  - manifest.json (hashes, seal metadata, optional signing certificate, public key)
 *  - signature.sig (Ed25519 signature over canonical manifest.json)
 *  - VERIFY_README.txt (offline & online verification instructions)
 */
async function createVerifiableBundle(pdfBuffer, options = {}) {
  const sealedResult = await sealAndWatermarkPdf(pdfBuffer, options);
  const { publicKeyPem, privateKey } = getEd25519KeyPair();

  const bundleId = 'BND-' + crypto.randomBytes(6).toString('hex').toUpperCase();
  const safePdfName = (options.originalName || options.filename || 'document.pdf')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  const pdfEntryName = safePdfName.toLowerCase().endsWith('.pdf') ? safePdfName : `${safePdfName}.pdf`;

  const manifest = {
    schema: 'vault-verifiable-bundle/v1',
    bundleId,
    createdAt: new Date().toISOString(),
    document: {
      filename: options.filename || pdfEntryName,
      originalName: options.originalName || pdfEntryName,
      sizeBytes: sealedResult.buffer.length,
      originalSha256: sealedResult.seal.originalSha256,
      sealedPdfSha256: sealedResult.seal.sealedSha256,
      watermarked: sealedResult.watermarked,
      pageCount: sealedResult.seal.pageCount
    },
    forensicSeal: {
      sealId: sealedResult.seal.sealId,
      hmacAlgorithm: 'HMAC-SHA256',
      hmacSignature: sealedResult.seal.hmacSignature,
      issuedAt: sealedResult.seal.timestamp,
      issuedToIp: sealedResult.seal.ip,
      geo: sealedResult.seal.geo
    },
    signingCertificate: options.certificate
      ? {
          id: options.certificate.id,
          signerName: options.certificate.signerName,
          signerEmail: options.certificate.signerEmail,
          signerRole: options.certificate.signerRole,
          signedAt: options.certificate.signedAt,
          docHash: options.certificate.docHash,
          checksum: options.certificate.checksum
        }
      : null,
    files: {
      [pdfEntryName]: {
        sha256: sealedResult.seal.sealedSha256,
        sizeBytes: sealedResult.buffer.length
      }
    },
    signatureAlgorithm: 'Ed25519',
    publicKeyPem
  };

  const manifestString = JSON.stringify(manifest, null, 2);
  const signatureBuffer = crypto.sign(null, Buffer.from(manifestString, 'utf-8'), privateKey);
  const signatureHex = signatureBuffer.toString('hex');

  const readme = [
    'VAULT PDF PORTAL — VERIFIABLE DOCUMENT BUNDLE',
    '================================================',
    `Bundle ID:     ${bundleId}`,
    `Seal ID:       ${sealedResult.seal.sealId}`,
    `Document:      ${pdfEntryName}`,
    `Sealed SHA256: ${sealedResult.seal.sealedSha256}`,
    `Orig SHA256:   ${sealedResult.seal.originalSha256}`,
    `Algorithm:     Ed25519 (manifest) + HMAC-SHA256 (PDF forensic seal)`,
    '',
    'HOW TO VERIFY:',
    '1. Online: Upload this .zip bundle (or the extracted PDF) at /verify-certificate.html',
    '2. Offline (Node.js):',
    '   - Verify SHA-256 of the PDF matches manifest.json -> files[name].sha256',
    '   - Verify signature.sig (hex) against manifest.json using manifest.publicKeyPem (Ed25519)',
    ''
  ].join('\n');

  const zip = new JSZip();
  zip.file(pdfEntryName, sealedResult.buffer);
  zip.file('manifest.json', manifestString);
  zip.file('signature.sig', signatureHex);
  zip.file('VERIFY_README.txt', readme);

  const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return {
    zipBuffer,
    bundleId,
    pdfEntryName,
    manifest,
    signatureHex,
    seal: sealedResult.seal
  };
}

/**
 * Verifies an uploaded Verifiable Document Bundle (.zip).
 */
async function verifyVerifiableBundle(zipBuffer) {
  const zip = await JSZip.loadAsync(zipBuffer);
  const manifestFile = zip.file('manifest.json');
  const sigFile = zip.file('signature.sig');

  if (!manifestFile || !sigFile) {
    return {
      verified: false,
      status: 'INVALID_BUNDLE',
      error: 'Bundle is missing manifest.json or signature.sig.'
    };
  }

  const manifestString = await manifestFile.async('string');
  const signatureHex = (await sigFile.async('string')).trim();

  let manifest;
  try {
    manifest = JSON.parse(manifestString);
  } catch (_) {
    return {
      verified: false,
      status: 'TAMPER_DETECTED',
      error: 'manifest.json is corrupted or invalid JSON.'
    };
  }

  const { publicKey } = getEd25519KeyPair();
  let signatureValid = false;
  try {
    signatureValid = crypto.verify(
      null,
      Buffer.from(manifestString, 'utf-8'),
      publicKey,
      Buffer.from(signatureHex, 'hex')
    );
  } catch (_) {
    signatureValid = false;
  }

  const fileChecks = [];
  let allFilesIntact = true;

  for (const [entryName, expected] of Object.entries(manifest.files || {})) {
    const entry = zip.file(entryName);
    if (!entry) {
      allFilesIntact = false;
      fileChecks.push({ file: entryName, intact: false, reason: 'Missing from bundle' });
      continue;
    }
    const content = await entry.async('nodebuffer');
    const actualHash = sha256Hex(content);
    const intact = actualHash === expected.sha256;
    if (!intact) allFilesIntact = false;
    fileChecks.push({
      file: entryName,
      intact,
      expectedSha256: expected.sha256,
      actualSha256: actualHash
    });
  }

  const verified = Boolean(signatureValid && allFilesIntact && fileChecks.length > 0);
  return {
    verified,
    status: verified ? 'CRYPTOGRAPHICALLY_VERIFIED_AND_INTACT' : 'TAMPER_DETECTED',
    bundleId: manifest.bundleId,
    createdAt: manifest.createdAt,
    document: manifest.document,
    forensicSeal: manifest.forensicSeal,
    signingCertificate: manifest.signingCertificate,
    signatureValid,
    allFilesIntact,
    fileChecks
  };
}

module.exports = {
  sha256Hex,
  getEd25519KeyPair,
  sealAndWatermarkPdf,
  inspectPdfSeal,
  createVerifiableBundle,
  verifyVerifiableBundle
};
