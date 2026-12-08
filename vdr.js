const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const db = require('./db');

const MONGO_ROOMS_KEY = 'vdr_rooms_v1';
const MONGO_HEATMAPS_KEY = 'vdr_heatmaps_v1';

const DEFAULT_NDA_TEXT =
  'CONFIDENTIALITY & NON-DISCLOSURE AGREEMENT: By accessing this Virtual Data Room, ' +
  'you acknowledge that all documents, financial records, and materials contained herein ' +
  'are strictly confidential and proprietary. You agree not to copy, redistribute, publish, ' +
  'or disclose any contents to third parties without prior written authorization from the owner.';

const vdrRooms = new Map(); // slug -> room object
const vdrHeatmaps = new Map(); // slug -> heatmap object
const openRoomViewCooldown = new Map(); // `${slug}|${ip}` -> timestamp ms

let storeDataDir = null;
let roomsFilePath = null;
let heatmapsFilePath = null;
let heatmapFlushTimer = null;

// ─── Token Helpers (HMAC-SHA256 stateless access tokens) ───────────────

function getVdrSigningSecret() {
  return (
    process.env.VAULT_SIGNING_SECRET ||
    process.env.ADMIN_SECRET ||
    process.env.MONGODB_URI ||
    'vault-vdr-secret-2026'
  );
}

function getTokenHmacKey() {
  return crypto
    .createHash('sha256')
    .update('vault-vdr-token-v1:' + getVdrSigningSecret())
    .digest();
}

function signVdrToken({ slug, email = 'anonymous', name = 'Guest', ttlMs = 24 * 60 * 60 * 1000 }) {
  const payload = {
    slug: String(slug),
    email: String(email || 'anonymous'),
    name: String(name || 'Guest'),
    exp: Date.now() + ttlMs
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigHex = crypto
    .createHmac('sha256', getTokenHmacKey())
    .update(payloadB64)
    .digest('hex');
  return `${payloadB64}.${sigHex}`;
}

function verifyVdrToken(token, expectedSlug) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigHex] = parts;
  if (!payloadB64 || !sigHex || !/^[0-9a-f]+$/i.test(sigHex)) return null;

  const expectedSigHex = crypto
    .createHmac('sha256', getTokenHmacKey())
    .update(payloadB64)
    .digest('hex');

  const sigBuf = Buffer.from(sigHex, 'hex');
  const expectedBuf = Buffer.from(expectedSigHex, 'hex');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (expectedSlug && payload.slug !== expectedSlug) return null;
    if (!payload.exp || Date.now() > Number(payload.exp)) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function isValidVdrToken(token, slug) {
  return Boolean(verifyVdrToken(token, slug));
}

// ─── Persistence Helpers (Disk JSON + MongoDB Atlas AppConfigModel) ──

function mapToObject(map) {
  const obj = {};
  for (const [k, v] of map.entries()) {
    obj[k] = v;
  }
  return obj;
}

function hydrateMapFromObject(targetMap, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  targetMap.clear();
  for (const [key, val] of Object.entries(obj)) {
    if (val && typeof val === 'object') {
      targetMap.set(key, val);
    }
  }
}

function writeJsonSafe(filePath, dataObj) {
  if (!filePath) return;
  try {
    if (storeDataDir && !fs.existsSync(storeDataDir)) {
      fs.mkdirSync(storeDataDir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(dataObj, null, 2), 'utf8');
  } catch (err) {
    console.error('[VDR] Disk write error:', err.message);
  }
}

function persistRoomsImmediate() {
  const dataObj = mapToObject(vdrRooms);
  writeJsonSafe(roomsFilePath, dataObj);

  if (mongoose.connection.readyState === 1 && db.AppConfigModel) {
    db.AppConfigModel.findOneAndUpdate(
      { key: MONGO_ROOMS_KEY },
      { key: MONGO_ROOMS_KEY, value: dataObj },
      { upsert: true }
    ).catch(err => console.error('[VDR] MongoDB rooms write error:', err.message));
  }
}

function persistHeatmapsImmediate() {
  if (heatmapFlushTimer) {
    clearTimeout(heatmapFlushTimer);
    heatmapFlushTimer = null;
  }
  const dataObj = mapToObject(vdrHeatmaps);
  writeJsonSafe(heatmapsFilePath, dataObj);

  if (mongoose.connection.readyState === 1 && db.AppConfigModel) {
    db.AppConfigModel.findOneAndUpdate(
      { key: MONGO_HEATMAPS_KEY },
      { key: MONGO_HEATMAPS_KEY, value: dataObj },
      { upsert: true }
    ).catch(err => console.error('[VDR] MongoDB heatmaps write error:', err.message));
  }
}

function scheduleHeatmapsPersist() {
  if (heatmapFlushTimer) return;
  heatmapFlushTimer = setTimeout(() => {
    heatmapFlushTimer = null;
    persistHeatmapsImmediate();
  }, 500);
  if (typeof heatmapFlushTimer.unref === 'function') {
    heatmapFlushTimer.unref();
  }
}

async function initVdrStore(dataDir) {
  storeDataDir = dataDir || path.join(__dirname, 'data');
  if (!fs.existsSync(storeDataDir)) {
    fs.mkdirSync(storeDataDir, { recursive: true });
  }

  roomsFilePath = path.join(storeDataDir, 'vdr_rooms.json');
  heatmapsFilePath = path.join(storeDataDir, 'vdr_heatmaps.json');

  // 1. Load local JSON snapshots first
  try {
    if (fs.existsSync(roomsFilePath)) {
      const raw = fs.readFileSync(roomsFilePath, 'utf8');
      if (raw.trim()) {
        hydrateMapFromObject(vdrRooms, JSON.parse(raw));
      }
    }
  } catch (err) {
    console.error('[VDR] Failed to load local vdr_rooms.json:', err.message);
  }

  try {
    if (fs.existsSync(heatmapsFilePath)) {
      const raw = fs.readFileSync(heatmapsFilePath, 'utf8');
      if (raw.trim()) {
        hydrateMapFromObject(vdrHeatmaps, JSON.parse(raw));
      }
    }
  } catch (err) {
    console.error('[VDR] Failed to load local vdr_heatmaps.json:', err.message);
  }

  // 2. Hydrate from MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1 && db.AppConfigModel) {
    try {
      const [roomsDoc, heatmapsDoc] = await Promise.all([
        db.AppConfigModel.findOne({ key: MONGO_ROOMS_KEY }).lean(),
        db.AppConfigModel.findOne({ key: MONGO_HEATMAPS_KEY }).lean()
      ]);

      if (roomsDoc && roomsDoc.value && typeof roomsDoc.value === 'object') {
        hydrateMapFromObject(vdrRooms, roomsDoc.value);
        writeJsonSafe(roomsFilePath, mapToObject(vdrRooms));
      } else if (vdrRooms.size > 0) {
        persistRoomsImmediate();
      }

      if (heatmapsDoc && heatmapsDoc.value && typeof heatmapsDoc.value === 'object') {
        hydrateMapFromObject(vdrHeatmaps, heatmapsDoc.value);
        writeJsonSafe(heatmapsFilePath, mapToObject(vdrHeatmaps));
      } else if (vdrHeatmaps.size > 0) {
        persistHeatmapsImmediate();
      }
    } catch (err) {
      console.error('[VDR] Failed to hydrate from MongoDB Atlas:', err.message);
    }
  }
}

// ─── Domain Helpers ──────────────────────────────────────────────────

function isRoomExpired(room) {
  return Boolean(room.expiresAt && Date.now() > new Date(room.expiresAt).getTime());
}

function isRoomMaxViewsReached(room) {
  return Boolean(room.maxViews && Number(room.maxViews) > 0 && (room.views || 0) >= Number(room.maxViews));
}

function sanitizeRoom(room) {
  if (!room) return null;
  const { passcodeHash, ...rest } = room;
  return {
    ...rest,
    requiresPasscode: Boolean(passcodeHash),
    shareUrl: '/room/' + room.slug,
    expired: isRoomExpired(room),
    maxViewsReached: isRoomMaxViewsReached(room)
  };
}

function ensureHeatmapEntry(slug) {
  let entry = vdrHeatmaps.get(slug);
  if (!entry || typeof entry !== 'object') {
    entry = { eventCount: 0, docs: {}, sessions: {} };
    vdrHeatmaps.set(slug, entry);
  }
  if (!entry.docs || typeof entry.docs !== 'object') entry.docs = {};
  if (!entry.sessions || typeof entry.sessions !== 'object') entry.sessions = {};
  if (typeof entry.eventCount !== 'number') entry.eventCount = 0;
  return entry;
}

function computeRoomMetrics(room) {
  const hm = vdrHeatmaps.get(room.slug);
  const sessionsObj = hm && hm.sessions ? hm.sessions : {};
  const sessionsList = Object.values(sessionsObj);

  const recipientSet = new Set();
  for (const s of sessionsList) {
    if (s.viewerEmail && s.viewerEmail !== 'anonymous') {
      recipientSet.add(s.viewerEmail.toLowerCase());
    } else if (s.ip) {
      recipientSet.add(s.ip);
    }
  }
  for (const nda of room.ndaAcceptances || []) {
    if (nda.visitorEmail && nda.visitorEmail !== 'anonymous') {
      recipientSet.add(nda.visitorEmail.toLowerCase());
    } else if (nda.ip) {
      recipientSet.add(nda.ip);
    }
  }

  let totalDurationMs = 0;
  for (const s of sessionsList) {
    totalDurationMs += Number(s.totalDurationMs) || 0;
  }

  const totalTimeSec = Math.round(totalDurationMs / 1000);
  const avgReadSeconds = sessionsList.length > 0 ? Math.round(totalTimeSec / sessionsList.length) : 0;

  return {
    totalViews: room.views || 0,
    uniqueRecipients: recipientSet.size,
    ndaCount: (room.ndaAcceptances || []).length,
    totalTimeSec,
    avgReadSeconds,
    sessionCount: sessionsList.length,
    eventCount: hm ? hm.eventCount || 0 : 0
  };
}

function getSafeDownloadFilename(name) {
  const clean = String(name || 'document.pdf').replace(/["\r\n\\/]/g, '_');
  return clean.toLowerCase().endsWith('.pdf') ? clean : `${clean}.pdf`;
}

function extractAccessToken(req) {
  const headerToken = req.headers['x-vdr-access'];
  const queryToken = req.query ? req.query.token : null;
  return String(headerToken || queryToken || '').trim();
}

// ─── Router Factory ──────────────────────────────────────────────────

function createVdrRouter(deps) {
  const router = express.Router();

  function requireOwnerOrAdmin(req, res, next) {
    if (deps.isAdmin && deps.isAdmin(req)) {
      req.vdrActor = { isAdmin: true, userId: 'admin', email: 'admin' };
      return next();
    }
    const session = deps.getUserSession ? deps.getUserSession(req) : null;
    if (session) {
      req.vdrActor = {
        isAdmin: false,
        userId: session.userId,
        email: session.email || session.userId
      };
      return next();
    }
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }

  function assertRoomOwnership(req, res, room) {
    if (!room) {
      res.status(404).json({ error: 'Virtual Data Room not found.' });
      return false;
    }
    if (!req.vdrActor.isAdmin && room.ownerUserId !== req.vdrActor.userId) {
      res.status(403).json({ error: 'Access denied. You do not own this data room.' });
      return false;
    }
    return true;
  }

  // ── 1. List available documents for VDR creation ──────────────────
  router.get('/api/vdr/available-docs', requireOwnerOrAdmin, (req, res) => {
    try {
      const documents = [];
      const seenKeys = new Set();

      // Public PDFs in UPLOADS_DIR
      if (deps.UPLOADS_DIR && fs.existsSync(deps.UPLOADS_DIR)) {
        const files = fs.readdirSync(deps.UPLOADS_DIR).filter(f => f.toLowerCase().endsWith('.pdf'));
        for (const filename of files) {
          try {
            const fullPath = path.join(deps.UPLOADS_DIR, filename);
            const stat = fs.statSync(fullPath);
            if (!stat.isFile()) continue;
            seenKeys.add(filename);
            documents.push({
              docKey: filename,
              originalName: filename.replace(/^\d+-\d+-/, ''),
              size: stat.size,
              source: 'public',
              category: 'Public'
            });
          } catch (_) {}
        }
      }

      // User documents metadata
      const allUserDocs = typeof deps.readUserDocuments === 'function' ? deps.readUserDocuments() : [];
      const visibleUserDocs = req.vdrActor.isAdmin
        ? allUserDocs
        : allUserDocs.filter(d => d.userId === req.vdrActor.userId);

      for (const d of visibleUserDocs) {
        const docKey = d.storedFilename || d.id;
        if (!docKey || seenKeys.has(docKey)) continue;
        seenKeys.add(docKey);
        documents.push({
          docKey,
          originalName: d.originalName || docKey,
          size: Number(d.size) || 0,
          source: d.visibility === 'public' && d.status !== 'unshared' ? 'public' : 'private',
          category: d.category || (d.visibility === 'public' ? 'Public' : 'Private')
        });
      }

      return res.json({ success: true, documents });
    } catch (err) {
      console.error('[VDR] available-docs error:', err.message);
      return res.status(500).json({ error: 'Failed to list available documents.' });
    }
  });

  // ── 2. Create a new Virtual Data Room ─────────────────────────────
  router.post('/api/vdr/rooms', requireOwnerOrAdmin, async (req, res) => {
    try {
      const {
        title,
        description,
        documents,
        requireNda,
        ndaText,
        passcode,
        allowDownload,
        watermarkDownloads,
        expiresAt,
        maxViews
      } = req.body || {};

      if (!title || !String(title).trim()) {
        return res.status(400).json({ error: 'Room title is required.' });
      }
      if (!Array.isArray(documents) || documents.length === 0) {
        return res.status(400).json({ error: 'At least one document must be selected.' });
      }

      const resolvedDocs = [];
      const seenDocKeys = new Set();

      for (const item of documents) {
        const rawKey = typeof item === 'string' ? item : item && item.docKey;
        if (!rawKey) {
          return res.status(400).json({ error: 'Invalid document entry in documents array.' });
        }

        const fileInfo = await deps.locatePdfFileWithCloud(rawKey);
        if (!fileInfo) {
          return res.status(404).json({ error: `Document not found: ${rawKey}` });
        }
        if (!req.vdrActor.isAdmin && !deps.canAccessPdfFile(req, fileInfo)) {
          return res.status(403).json({ error: `Not authorized to include document: ${rawKey}` });
        }

        const docKey = fileInfo.filename || rawKey;
        if (seenDocKeys.has(docKey)) continue;
        seenDocKeys.add(docKey);

        resolvedDocs.push({
          docKey,
          originalName:
            (typeof item === 'object' && item.originalName) ||
            fileInfo.originalName ||
            docKey,
          size: Number(fileInfo.size) || 0,
          category:
            (typeof item === 'object' && item.category) ||
            (fileInfo.userDoc && fileInfo.userDoc.category) ||
            (fileInfo.isUserDoc ? 'Private' : 'Public')
        });
      }

      let passcodeHash = null;
      if (passcode && String(passcode).trim()) {
        passcodeHash = await bcrypt.hash(String(passcode).trim(), 10);
      }

      let normalizedExpiresAt = null;
      if (expiresAt) {
        const parsedDate = new Date(expiresAt);
        if (Number.isNaN(parsedDate.getTime())) {
          return res.status(400).json({ error: 'Invalid expiresAt timestamp.' });
        }
        normalizedExpiresAt = parsedDate.toISOString();
      }

      const id = 'VDR-' + crypto.randomBytes(5).toString('hex').toUpperCase();
      const slug = crypto.randomBytes(8).toString('hex');

      const room = {
        id,
        slug,
        ownerUserId: req.vdrActor.userId,
        ownerEmail: req.vdrActor.email,
        title: String(title).trim(),
        description: String(description || '').trim(),
        documents: resolvedDocs,
        requireNda: Boolean(requireNda),
        ndaText: String(ndaText && String(ndaText).trim() ? ndaText : DEFAULT_NDA_TEXT),
        passcodeHash,
        allowDownload: allowDownload !== false,
        watermarkDownloads: watermarkDownloads !== false,
        expiresAt: normalizedExpiresAt,
        maxViews: maxViews && Number(maxViews) > 0 ? Math.floor(Number(maxViews)) : null,
        views: 0,
        revoked: false,
        ndaAcceptances: [],
        createdAt: new Date().toISOString()
      };

      vdrRooms.set(slug, room);
      persistRoomsImmediate();

      const sanitized = sanitizeRoom(room);
      return res.status(201).json({
        success: true,
        room: sanitized,
        shareUrl: sanitized.shareUrl
      });
    } catch (err) {
      console.error('[VDR] Create room error:', err.message);
      return res.status(500).json({ error: 'Failed to create Virtual Data Room.' });
    }
  });

  // ── 3. List VDRs owned by actor (or all for admin) ────────────────
  router.get('/api/vdr/rooms', requireOwnerOrAdmin, (req, res) => {
    try {
      const rooms = [];
      for (const room of vdrRooms.values()) {
        if (!req.vdrActor.isAdmin && room.ownerUserId !== req.vdrActor.userId) {
          continue;
        }
        rooms.push({
          ...sanitizeRoom(room),
          ...computeRoomMetrics(room)
        });
      }

      rooms.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return res.json({ success: true, rooms });
    } catch (err) {
      console.error('[VDR] List rooms error:', err.message);
      return res.status(500).json({ error: 'Failed to load Virtual Data Rooms.' });
    }
  });

  // ── 4. Update VDR settings ────────────────────────────────────────
  router.patch('/api/vdr/rooms/:slug', requireOwnerOrAdmin, async (req, res) => {
    try {
      const room = vdrRooms.get(req.params.slug);
      if (!assertRoomOwnership(req, res, room)) return;

      const {
        title,
        description,
        revoked,
        allowDownload,
        watermarkDownloads,
        requireNda,
        ndaText,
        expiresAt,
        maxViews,
        passcode
      } = req.body || {};

      if (title !== undefined) {
        if (!String(title).trim()) {
          return res.status(400).json({ error: 'Title cannot be empty.' });
        }
        room.title = String(title).trim();
      }
      if (description !== undefined) room.description = String(description || '').trim();
      if (revoked !== undefined) room.revoked = Boolean(revoked);
      if (allowDownload !== undefined) room.allowDownload = Boolean(allowDownload);
      if (watermarkDownloads !== undefined) room.watermarkDownloads = Boolean(watermarkDownloads);
      if (requireNda !== undefined) room.requireNda = Boolean(requireNda);
      if (ndaText !== undefined) {
        room.ndaText = String(ndaText && String(ndaText).trim() ? ndaText : DEFAULT_NDA_TEXT);
      }
      if (expiresAt !== undefined) {
        if (!expiresAt) {
          room.expiresAt = null;
        } else {
          const parsedDate = new Date(expiresAt);
          if (Number.isNaN(parsedDate.getTime())) {
            return res.status(400).json({ error: 'Invalid expiresAt timestamp.' });
          }
          room.expiresAt = parsedDate.toISOString();
        }
      }
      if (maxViews !== undefined) {
        room.maxViews = maxViews && Number(maxViews) > 0 ? Math.floor(Number(maxViews)) : null;
      }
      if (passcode !== undefined) {
        room.passcodeHash =
          passcode && String(passcode).trim()
            ? await bcrypt.hash(String(passcode).trim(), 10)
            : null;
      }

      room.updatedAt = new Date().toISOString();
      persistRoomsImmediate();

      return res.json({ success: true, room: sanitizeRoom(room) });
    } catch (err) {
      console.error('[VDR] Update room error:', err.message);
      return res.status(500).json({ error: 'Failed to update Virtual Data Room.' });
    }
  });

  // ── 5. Delete VDR and its heatmap telemetry ───────────────────────
  router.delete('/api/vdr/rooms/:slug', requireOwnerOrAdmin, (req, res) => {
    try {
      const room = vdrRooms.get(req.params.slug);
      if (!assertRoomOwnership(req, res, room)) return;

      vdrRooms.delete(room.slug);
      vdrHeatmaps.delete(room.slug);
      persistRoomsImmediate();
      persistHeatmapsImmediate();

      return res.json({ success: true });
    } catch (err) {
      console.error('[VDR] Delete room error:', err.message);
      return res.status(500).json({ error: 'Failed to delete Virtual Data Room.' });
    }
  });

  // ── 6. Room Page-Level Heatmap & Session Analytics ────────────────
  router.get('/api/vdr/rooms/:slug/analytics', requireOwnerOrAdmin, (req, res) => {
    try {
      const room = vdrRooms.get(req.params.slug);
      if (!assertRoomOwnership(req, res, room)) return;

      const hm = vdrHeatmaps.get(room.slug) || { eventCount: 0, docs: {}, sessions: {} };

      const documentsAnalytics = room.documents.map(doc => {
        const docHeat = (hm.docs && hm.docs[doc.docKey]) || { pages: {} };
        const rawPages = docHeat.pages || {};

        let maxPageDurationMs = 0;
        for (const pStats of Object.values(rawPages)) {
          const ms = Number(pStats.totalDurationMs) || 0;
          if (ms > maxPageDurationMs) maxPageDurationMs = ms;
        }

        const pages = Object.entries(rawPages)
          .map(([pageNumStr, pStats]) => {
            const pageNumber = Number(pageNumStr);
            const views = Number(pStats.views) || 0;
            const totalMs = Number(pStats.totalDurationMs) || 0;
            const totalTimeSec = Number((totalMs / 1000).toFixed(1));
            const avgTimeSec = views > 0 ? Number((totalTimeSec / views).toFixed(1)) : 0;
            const heatScore =
              maxPageDurationMs > 0 ? Math.round((totalMs / maxPageDurationMs) * 100) : 0;

            return {
              pageNumber,
              views,
              totalTimeSec,
              avgTimeSec,
              heatScore
            };
          })
          .sort((a, b) => a.pageNumber - b.pageNumber);

        return {
          docKey: doc.docKey,
          originalName: doc.originalName,
          size: doc.size,
          category: doc.category,
          totalTimeSec: Number(
            pages.reduce((sum, p) => sum + p.totalTimeSec, 0).toFixed(1)
          ),
          pages
        };
      });

      const sessions = Object.values(hm.sessions || {})
        .map(s => ({
          ...s,
          totalTimeSec: Number(((Number(s.totalDurationMs) || 0) / 1000).toFixed(1))
        }))
        .sort(
          (a, b) =>
            new Date(b.lastActiveAt || 0).getTime() - new Date(a.lastActiveAt || 0).getTime()
        );

      const ndaAcceptances = [...(room.ndaAcceptances || [])].sort(
        (a, b) => new Date(b.acceptedAt || 0).getTime() - new Date(a.acceptedAt || 0).getTime()
      );

      return res.json({
        success: true,
        room: {
          ...sanitizeRoom(room),
          ...computeRoomMetrics(room)
        },
        documentsAnalytics,
        sessions,
        ndaAcceptances
      });
    } catch (err) {
      console.error('[VDR] Analytics error:', err.message);
      return res.status(500).json({ error: 'Failed to load room analytics.' });
    }
  });

  // ── 7. Admin Global VDR Overview ──────────────────────────────────
  router.get('/api/admin/vdr/overview', deps.requireAdmin, (req, res) => {
    try {
      const rooms = [];
      const allNdaSignatures = [];

      let activeRooms = 0;
      let totalViews = 0;
      let totalNdaSignatures = 0;
      let totalHeatmapEvents = 0;
      let totalDwellSecAll = 0;
      let totalSessionsAll = 0;

      for (const room of vdrRooms.values()) {
        const metrics = computeRoomMetrics(room);
        const sanitized = sanitizeRoom(room);
        const active = !room.revoked && !sanitized.expired && !sanitized.maxViewsReached;
        if (active) activeRooms += 1;

        totalViews += metrics.totalViews;
        totalNdaSignatures += metrics.ndaCount;
        totalHeatmapEvents += metrics.eventCount;
        totalDwellSecAll += metrics.totalTimeSec;
        totalSessionsAll += metrics.sessionCount;

        rooms.push({
          ...sanitized,
          ...metrics,
          active
        });

        for (const sig of room.ndaAcceptances || []) {
          allNdaSignatures.push({
            ...sig,
            roomId: room.id,
            roomSlug: room.slug,
            roomTitle: room.title
          });
        }
      }

      rooms.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      allNdaSignatures.sort(
        (a, b) => new Date(b.acceptedAt || 0).getTime() - new Date(a.acceptedAt || 0).getTime()
      );

      const avgDwellSec =
        totalSessionsAll > 0 ? Math.round(totalDwellSecAll / totalSessionsAll) : 0;

      return res.json({
        success: true,
        summary: {
          totalRooms: vdrRooms.size,
          activeRooms,
          totalViews,
          totalNdaSignatures,
          totalHeatmapEvents,
          avgDwellSec
        },
        rooms,
        recentNdaSignatures: allNdaSignatures.slice(0, 50)
      });
    } catch (err) {
      console.error('[VDR] Admin overview error:', err.message);
      return res.status(500).json({ error: 'Failed to load VDR overview.' });
    }
  });

  // ── 8. Public Room Metadata & Access Check ────────────────────────
  router.get('/api/vdr/public/:slug', (req, res) => {
    try {
      const room = vdrRooms.get(req.params.slug);
      if (!room) {
        return res.status(404).json({ error: 'Virtual Data Room not found.' });
      }

      const expired = isRoomExpired(room);
      const maxViewsReached = isRoomMaxViewsReached(room);
      const token = extractAccessToken(req);
      const hasValidToken = isValidVdrToken(token, room.slug);
      const isOpenRoom = !room.requireNda && !room.passcodeHash;

      const unlocked = Boolean(
        !room.revoked &&
          !expired &&
          (isOpenRoom ? !maxViewsReached || hasValidToken : hasValidToken)
      );

      // Conservatively increment views on clean open-room access (debounced per IP+slug)
      if (unlocked && isOpenRoom && !token) {
        const ip = deps.getVisitorIP ? deps.getVisitorIP(req) : req.ip || 'unknown';
        const cooldownKey = `${room.slug}|${ip}`;
        const now = Date.now();
        const lastViewedAt = openRoomViewCooldown.get(cooldownKey) || 0;
        if (now - lastViewedAt > 5 * 60 * 1000) {
          openRoomViewCooldown.set(cooldownKey, now);
          if (openRoomViewCooldown.size > 5000) {
            const oldest = openRoomViewCooldown.keys().next().value;
            if (oldest) openRoomViewCooldown.delete(oldest);
          }
          room.views = (room.views || 0) + 1;
          persistRoomsImmediate();
        }
      }

      return res.json({
        success: true,
        slug: room.slug,
        title: room.title,
        description: room.description,
        requireNda: room.requireNda,
        ndaText: room.ndaText,
        requiresPasscode: Boolean(room.passcodeHash),
        unlocked,
        allowDownload: room.allowDownload,
        watermarkDownloads: room.watermarkDownloads,
        expiresAt: room.expiresAt,
        revoked: room.revoked,
        expired,
        maxViewsReached,
        documentCount: room.documents.length,
        documents: unlocked ? room.documents : []
      });
    } catch (err) {
      console.error('[VDR] Public room fetch error:', err.message);
      return res.status(500).json({ error: 'Failed to load Virtual Data Room.' });
    }
  });

  // ── 9. Unlock VDR (Passcode + NDA Acceptance) ─────────────────────
  router.post('/api/vdr/public/:slug/unlock', async (req, res) => {
    try {
      const room = vdrRooms.get(req.params.slug);
      if (!room) {
        return res.status(404).json({ error: 'Virtual Data Room not found.' });
      }
      if (room.revoked) {
        return res.status(403).json({ error: 'Access to this Virtual Data Room has been revoked.' });
      }
      if (isRoomExpired(room)) {
        return res.status(403).json({ error: 'This Virtual Data Room link has expired.' });
      }
      if (isRoomMaxViewsReached(room)) {
        return res.status(403).json({ error: 'Maximum view limit reached for this Virtual Data Room.' });
      }

      const { passcode, ndaAccepted, visitorName, visitorEmail } = req.body || {};

      if (room.passcodeHash) {
        if (!passcode || !(await bcrypt.compare(String(passcode), room.passcodeHash))) {
          return res.status(401).json({ error: 'Incorrect passcode.' });
        }
      }

      const trimmedName = String(visitorName || '').trim();
      const trimmedEmail = String(visitorEmail || '').trim();

      if (room.requireNda) {
        if (ndaAccepted !== true) {
          return res.status(400).json({ error: 'You must accept the NDA to enter this data room.' });
        }
        if (!trimmedName && !trimmedEmail) {
          return res
            .status(400)
            .json({ error: 'Please provide your name or email address to sign the NDA.' });
        }
      }

      const finalName = trimmedName || 'Guest';
      const finalEmail = trimmedEmail || 'anonymous';
      const ip = deps.getVisitorIP ? deps.getVisitorIP(req) : req.ip || 'Unknown';
      let geo = null;
      if (typeof deps.resolveGeoIP === 'function') {
        try {
          geo = await deps.resolveGeoIP(ip, req);
        } catch (_) {}
      }

      if (room.requireNda || ndaAccepted === true) {
        if (!Array.isArray(room.ndaAcceptances)) room.ndaAcceptances = [];
        room.ndaAcceptances.push({
          visitorName: finalName,
          visitorEmail: finalEmail,
          ip,
          geo,
          acceptedAt: new Date().toISOString(),
          userAgent: req.headers['user-agent'] || ''
        });
      }

      room.views = (room.views || 0) + 1;
      persistRoomsImmediate();

      const vdrAccessToken = signVdrToken({
        slug: room.slug,
        email: finalEmail,
        name: finalName
      });

      return res.json({
        success: true,
        vdrAccessToken,
        documents: room.documents
      });
    } catch (err) {
      console.error('[VDR] Unlock error:', err.message);
      return res.status(500).json({ error: 'Failed to unlock Virtual Data Room.' });
    }
  });

  // ── 10. Serve / Watermark-Download VDR Document ───────────────────
  router.get('/api/vdr/public/:slug/file/:docKey', async (req, res) => {
    try {
      const room = vdrRooms.get(req.params.slug);
      if (!room) {
        return res.status(404).json({ error: 'Virtual Data Room not found.' });
      }
      if (room.revoked) {
        return res.status(403).json({ error: 'Virtual Data Room access has been revoked.' });
      }
      if (isRoomExpired(room)) {
        return res.status(403).json({ error: 'Virtual Data Room has expired.' });
      }

      const token = extractAccessToken(req);
      const tokenPayload = verifyVdrToken(token, room.slug);
      const isLockedRoom = Boolean(room.requireNda || room.passcodeHash);

      if (isLockedRoom) {
        if (!tokenPayload) {
          return res.status(401).json({ error: 'Valid VDR access token required.' });
        }
      } else if (isRoomMaxViewsReached(room) && !tokenPayload) {
        return res.status(403).json({ error: 'Maximum view limit reached for this Virtual Data Room.' });
      }

      let requestedKey = req.params.docKey;
      try {
        requestedKey = decodeURIComponent(requestedKey);
      } catch (_) {}

      const docMeta = room.documents.find(
        d => d.docKey === req.params.docKey || d.docKey === requestedKey
      );
      if (!docMeta) {
        return res.status(404).json({ error: 'Document not found in this Virtual Data Room.' });
      }

      const fileInfo = await deps.locatePdfFileWithCloud(docMeta.docKey);
      if (!fileInfo || !fileInfo.filePath || !fs.existsSync(fileInfo.filePath)) {
        return res.status(404).json({ error: 'Document file is unavailable.' });
      }

      const downloadName = getSafeDownloadFilename(docMeta.originalName || docMeta.docKey);

      if (req.query.download === '1') {
        if (!room.allowDownload) {
          return res.status(403).json({ error: 'Downloads are disabled for this Virtual Data Room.' });
        }

        const rawBytes = fs.readFileSync(fileInfo.filePath);

        if (
          room.watermarkDownloads &&
          deps.cryptoPdf &&
          typeof deps.cryptoPdf.sealAndWatermarkPdf === 'function'
        ) {
          const ip = deps.getVisitorIP ? deps.getVisitorIP(req) : req.ip || '0.0.0.0';
          let geo = null;
          if (typeof deps.resolveGeoIP === 'function') {
            try {
              geo = await deps.resolveGeoIP(ip, req);
            } catch (_) {}
          }

          const sealed = await deps.cryptoPdf.sealAndWatermarkPdf(rawBytes, {
            filename: docMeta.docKey,
            originalName: docMeta.originalName || docMeta.docKey,
            ip,
            lat: geo && geo.lat != null ? geo.lat : null,
            lon: geo && geo.lon != null ? geo.lon : null,
            timestamp: new Date().toISOString()
          });

          if (sealed && sealed.seal && typeof deps.recordVaultSeal === 'function') {
            deps.recordVaultSeal(sealed.seal);
          }

          const outBuffer = sealed && sealed.buffer ? sealed.buffer : rawBytes;
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
          res.setHeader('Content-Length', outBuffer.length);
          res.setHeader('Cache-Control', 'private, no-store');
          return res.send(outBuffer);
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
        res.setHeader('Content-Length', rawBytes.length);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.send(rawBytes);
      }

      // Inline PDF viewing stream
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${downloadName}"`);
      res.setHeader('Cache-Control', 'private, no-store');

      const stream = fs.createReadStream(fileInfo.filePath);
      stream.on('error', err => {
        console.error('[VDR] File stream error:', err.message);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream document.' });
        } else {
          res.destroy();
        }
      });
      return stream.pipe(res);
    } catch (err) {
      console.error('[VDR] Public file error:', err.message);
      if (!res.headersSent) {
        return res.status(500).json({ error: 'Failed to serve document.' });
      }
    }
  });

  // ── 11. Page-Level Dwell Time Heatmap Beacon ──────────────────────
  router.post(
    '/api/vdr/heatmap/beacon',
    express.text({ type: '*/*', limit: '256kb' }),
    async (req, res) => {
      try {
        let payload = req.body;
        if (typeof payload === 'string') {
          try {
            payload = JSON.parse(payload);
          } catch (_) {
            return res.status(400).json({ error: 'Invalid JSON beacon payload.' });
          }
        }
        if (!payload || typeof payload !== 'object') {
          return res.status(400).json({ error: 'Beacon payload required.' });
        }

        const slug = String(payload.slug || '').trim();
        const docKey = String(payload.docKey || '').trim();
        const pageNumber = Math.floor(Number(payload.pageNumber));
        const rawDuration = Number(payload.durationMs);

        if (!slug || !docKey || !Number.isFinite(pageNumber) || pageNumber < 1) {
          return res.status(400).json({ error: 'Invalid slug, docKey, or pageNumber.' });
        }

        const room = vdrRooms.get(slug);
        if (!room) {
          return res.status(404).json({ error: 'Virtual Data Room not found.' });
        }
        const docInRoom = room.documents.some(d => d.docKey === docKey);
        if (!docInRoom) {
          return res.status(404).json({ error: 'Document not part of this Virtual Data Room.' });
        }

        const durationMs = Math.min(
          600000,
          Math.max(100, Number.isFinite(rawDuration) ? Math.round(rawDuration) : 100)
        );

        const token = String(
          payload.token || payload.vdrAccessToken || extractAccessToken(req) || ''
        ).trim();
        const tokenPayload = verifyVdrToken(token, slug);

        const viewerEmail =
          (tokenPayload && tokenPayload.email) ||
          String(payload.viewerEmail || 'anonymous').trim() ||
          'anonymous';
        const viewerName =
          (tokenPayload && tokenPayload.name) ||
          String(payload.viewerName || 'Guest').trim() ||
          'Guest';

        const ip = deps.getVisitorIP ? deps.getVisitorIP(req) : req.ip || 'Unknown';
        const sessionId =
          String(payload.sessionId || '').trim() || `${viewerEmail}|${ip}`;

        const hm = ensureHeatmapEntry(slug);
        hm.eventCount += 1;

        if (!hm.docs[docKey]) hm.docs[docKey] = { pages: {} };
        if (!hm.docs[docKey].pages[pageNumber]) {
          hm.docs[docKey].pages[pageNumber] = { views: 0, totalDurationMs: 0 };
        }
        const pageStats = hm.docs[docKey].pages[pageNumber];
        pageStats.totalDurationMs += durationMs;

        const nowIso = new Date().toISOString();
        let session = hm.sessions[sessionId];
        if (!session) {
          let geo = null;
          if (typeof deps.resolveGeoIP === 'function') {
            try {
              geo = await deps.resolveGeoIP(ip, req);
            } catch (_) {}
          }
          session = {
            sessionId,
            viewerEmail,
            viewerName,
            ip,
            geo,
            pageDurations: {},
            pagesVisited: [],
            totalDurationMs: 0,
            lastPageKey: null,
            startedAt: nowIso,
            lastActiveAt: nowIso
          };
          hm.sessions[sessionId] = session;
        } else {
          if (viewerEmail !== 'anonymous' && session.viewerEmail === 'anonymous') {
            session.viewerEmail = viewerEmail;
          }
          if (viewerName !== 'Guest' && session.viewerName === 'Guest') {
            session.viewerName = viewerName;
          }
        }

        const currentPageKey = `${docKey}:${pageNumber}`;
        if (session.lastPageKey !== currentPageKey || payload.isPageEnter === true) {
          pageStats.views += 1;
          session.lastPageKey = currentPageKey;
        }

        if (!session.pageDurations[docKey]) session.pageDurations[docKey] = {};
        session.pageDurations[docKey][pageNumber] =
          (session.pageDurations[docKey][pageNumber] || 0) + durationMs;

        const existingVisit = session.pagesVisited.find(
          v => v.docKey === docKey && v.pageNumber === pageNumber
        );
        if (existingVisit) {
          existingVisit.durationMs += durationMs;
          existingVisit.lastVisitedAt = nowIso;
        } else {
          session.pagesVisited.push({
            docKey,
            pageNumber,
            durationMs,
            firstVisitedAt: nowIso,
            lastVisitedAt: nowIso
          });
        }

        session.totalDurationMs += durationMs;
        session.lastActiveAt = nowIso;

        scheduleHeatmapsPersist();
        return res.json({ success: true });
      } catch (err) {
        console.error('[VDR] Heatmap beacon error:', err.message);
        return res.status(500).json({ error: 'Failed to record heatmap telemetry.' });
      }
    }
  );

  return router;
}

module.exports = {
  initVdrStore,
  createVdrRouter
};
