/* ═══════════════════════════════════════════════════════════════
   VAULT — Virtual Data Room (VDR) Builder & Page-Level Heatmap UI
   Self-contained module for Dashboard (#vdr-dashboard-root) and
   Admin Command Center (#vdr-admin-root).
   ═══════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  const STYLE_ID = 'vdr-studio-styles';
  const MODAL_ROOT_ID = 'vdr-studio-modal-root';
  const TOAST_ROOT_ID = 'vdr-studio-toast-root';

  const DEFAULT_NDA_TEXT =
    'CONFIDENTIALITY & NON-DISCLOSURE AGREEMENT\n\n' +
    'By accessing this Virtual Data Room, you agree that all documents, financial records, ' +
    'technical specifications, and materials contained herein are strictly confidential and proprietary. ' +
    'You agree not to copy, distribute, publish, or disclose any contents to third parties without prior ' +
    'written authorization from the document owner. All access, page views, and dwell times are logged.';

  const state = {
    dashboardRoot: null,
    dashboardRooms: [],
    dashboardLoading: false,
    dashboardError: null,

    adminRoot: null,
    adminOverview: null,
    adminRooms: [],
    adminSignatures: [],
    adminSearch: '',
    adminLoading: false,
    adminError: null,

    activeModalMode: null, // 'create' | 'heatmap' | null
    activeContext: 'user', // 'user' | 'admin'
    availableDocs: [],
    availableDocsLoading: false,
    heatmapData: null,
    heatmapSlug: null,
    selectedDocIndex: 0
  };

  // ─── Utilities ─────────────────────────────────────────────────
  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(sec) {
    const num = Number(sec);
    if (!Number.isFinite(num) || num <= 0) return '0s';
    if (num < 60) return Math.round(num) + 's';
    const mins = Math.floor(num / 60);
    const remSec = Math.round(num % 60);
    if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remMin = mins % 60;
    return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
  }

  function formatBytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let idx = 0;
    let val = num;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
  }

  function formatDateTime(value) {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return escapeHtml(String(value));
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function formatGeo(geo, fallbackObj) {
    if (typeof geo === 'string' && geo.trim()) return geo.trim();
    if (geo && typeof geo === 'object') {
      const parts = [geo.city, geo.region, geo.country || geo.countryName || geo.countryCode].filter(Boolean);
      if (parts.length) return parts.join(', ');
      if (geo.label) return String(geo.label);
    }
    if (fallbackObj && typeof fallbackObj === 'object') {
      const parts = [fallbackObj.city, fallbackObj.region, fallbackObj.country].filter(Boolean);
      if (parts.length) return parts.join(', ');
    }
    return 'Unknown Location';
  }

  function getExpiryInfo(room) {
    if (!room) return { label: 'Unknown', tone: 'neutral', active: false };
    const status = String(room.status || '').toLowerCase();
    if (room.revoked || status === 'revoked' || status === 'deleted') {
      return { label: 'Revoked', tone: 'danger', active: false };
    }
    if (room.expired || status === 'expired') {
      return { label: 'Expired', tone: 'danger', active: false };
    }
    const expVal = room.expiresAt || room.expiryDate || null;
    if (!expVal || String(room.expiry || '').toLowerCase() === 'never') {
      return { label: 'Never Expires', tone: 'active', active: true };
    }
    const expTime = new Date(expVal).getTime();
    if (Number.isNaN(expTime)) {
      return { label: String(room.expiry || 'Active'), tone: 'active', active: true };
    }
    const diffMs = expTime - Date.now();
    if (diffMs <= 0) {
      return { label: 'Expired', tone: 'danger', active: false };
    }
    const diffHours = Math.ceil(diffMs / (1000 * 60 * 60));
    if (diffHours < 24) {
      return { label: `Expires in ${diffHours}h`, tone: 'warn', active: true };
    }
    const diffDays = Math.ceil(diffHours / 24);
    return {
      label: `Expires in ${diffDays}d`,
      tone: diffDays <= 2 ? 'warn' : 'active',
      active: true
    };
  }

  // Cool (rgba(59,130,246)) -> Warm (#f59e0b) -> Hot (#ef4444)
  function getHeatColors(scoreRaw) {
    const score = Math.max(0, Math.min(100, Number(scoreRaw) || 0));
    let r, g, b;
    if (score <= 50) {
      const t = score / 50;
      r = Math.round(59 + (245 - 59) * t);
      g = Math.round(130 + (158 - 130) * t);
      b = Math.round(246 + (11 - 246) * t);
    } else {
      const t = (score - 50) / 50;
      r = Math.round(245 + (239 - 245) * t);
      g = Math.round(158 + (68 - 158) * t);
      b = Math.round(11 + (68 - 11) * t);
    }
    const alpha = score === 0 ? 0.12 : 0.16 + (score / 100) * 0.28;
    const borderAlpha = score === 0 ? 0.28 : 0.4 + (score / 100) * 0.45;
    return {
      score: Math.round(score),
      solid: `rgb(${r}, ${g}, ${b})`,
      bg: `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`,
      border: `rgba(${r}, ${g}, ${b}, ${borderAlpha.toFixed(3)})`,
      glow: `rgba(${r}, ${g}, ${b}, 0.24)`
    };
  }

  function showToast(message, type = 'success') {
    let container = document.getElementById(TOAST_ROOT_ID);
    if (!container) {
      container = document.createElement('div');
      container.id = TOAST_ROOT_ID;
      container.className = 'vdr-toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `vdr-toast vdr-toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('vdr-toast-out');
      setTimeout(() => toast.remove(), 260);
    }, 3200);
  }

  async function copyRoomLink(slug) {
    const url = `${window.location.origin}/room/${encodeURIComponent(slug)}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast(`Copied link: /room/${slug}`, 'success');
    } catch (_) {
      showToast(`Room URL: ${url}`, 'info');
    }
  }

  // ─── Scoped Styles ─────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .vdr-scope {
        --vdr-bg: #ffffff;
        --vdr-surface: #faf9fc;
        --vdr-surface-2: #f3f0f8;
        --vdr-text: #2e211d;
        --vdr-text-muted: #6e5f59;
        --vdr-border: #e2dce8;
        --vdr-accent: #6366f1;
        --vdr-accent-strong: #4f46e5;
        --vdr-accent-soft: rgba(99, 102, 241, 0.1);
        --vdr-success: #059669;
        --vdr-success-soft: rgba(16, 185, 129, 0.12);
        --vdr-warn: #d97706;
        --vdr-warn-soft: rgba(245, 158, 11, 0.14);
        --vdr-danger: #dc2626;
        --vdr-danger-soft: rgba(239, 68, 68, 0.12);
        --vdr-shadow: 0 4px 20px rgba(36, 26, 22, 0.06);
        font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        color: var(--vdr-text);
      }

      .vdr-scope.vdr-dark,
      body.quantum-hud-mode .vdr-scope {
        --vdr-bg: rgba(15, 23, 42, 0.82);
        --vdr-surface: rgba(15, 23, 42, 0.62);
        --vdr-surface-2: rgba(30, 41, 59, 0.72);
        --vdr-text: #f1f5f9;
        --vdr-text-muted: #94a3b8;
        --vdr-border: rgba(148, 163, 184, 0.2);
        --vdr-accent: #818cf8;
        --vdr-accent-strong: #6366f1;
        --vdr-accent-soft: rgba(129, 140, 248, 0.16);
        --vdr-success: #34d399;
        --vdr-success-soft: rgba(52, 211, 153, 0.15);
        --vdr-warn: #fbbf24;
        --vdr-warn-soft: rgba(251, 191, 36, 0.16);
        --vdr-danger: #f87171;
        --vdr-danger-soft: rgba(248, 113, 113, 0.16);
        --vdr-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
      }

      .vdr-panel {
        background: var(--vdr-bg);
        border: 1px solid var(--vdr-border);
        border-radius: 16px;
        padding: 24px;
        box-shadow: var(--vdr-shadow);
        margin-top: 24px;
        backdrop-filter: blur(12px);
      }

      .vdr-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
        margin-bottom: 20px;
      }

      .vdr-title-wrap h3,
      .vdr-title-wrap h2 {
        margin: 0 0 4px 0;
        font-size: 1.25rem;
        font-weight: 800;
        color: var(--vdr-text);
        display: flex;
        align-items: center;
        gap: 10px;
      }

      .vdr-subtitle {
        margin: 0;
        font-size: 0.88rem;
        color: var(--vdr-text-muted);
      }

      .vdr-toolbar-actions {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
      }

      .vdr-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        padding: 9px 16px;
        border-radius: 10px;
        font-size: 0.85rem;
        font-weight: 600;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface);
        color: var(--vdr-text);
        cursor: pointer;
        transition: all 0.18s ease;
        line-height: 1.2;
      }
      .vdr-btn:hover:not(:disabled) {
        transform: translateY(-1px);
        border-color: var(--vdr-accent);
      }
      .vdr-btn:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .vdr-btn-primary {
        background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
        color: #ffffff;
        border-color: transparent;
        box-shadow: 0 4px 14px rgba(99, 102, 241, 0.28);
      }
      .vdr-btn-primary:hover:not(:disabled) {
        filter: brightness(1.06);
        border-color: transparent;
      }
      .vdr-btn-danger {
        color: var(--vdr-danger);
        background: var(--vdr-danger-soft);
        border-color: rgba(239, 68, 68, 0.28);
      }
      .vdr-btn-danger:hover:not(:disabled) {
        border-color: var(--vdr-danger);
      }
      .vdr-btn-sm {
        padding: 6px 11px;
        font-size: 0.78rem;
        border-radius: 8px;
      }

      .vdr-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 3px 9px;
        border-radius: 999px;
        font-size: 0.72rem;
        font-weight: 700;
        letter-spacing: 0.02em;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface-2);
        color: var(--vdr-text-muted);
        white-space: nowrap;
      }
      .vdr-badge-accent {
        background: var(--vdr-accent-soft);
        color: var(--vdr-accent);
        border-color: rgba(99, 102, 241, 0.3);
      }
      .vdr-badge-success {
        background: var(--vdr-success-soft);
        color: var(--vdr-success);
        border-color: rgba(16, 185, 129, 0.3);
      }
      .vdr-badge-warn {
        background: var(--vdr-warn-soft);
        color: var(--vdr-warn);
        border-color: rgba(245, 158, 11, 0.3);
      }
      .vdr-badge-danger {
        background: var(--vdr-danger-soft);
        color: var(--vdr-danger);
        border-color: rgba(239, 68, 68, 0.3);
      }

      /* Room Cards Grid (User Dashboard) */
      .vdr-cards-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
        gap: 16px;
      }
      .vdr-room-card {
        background: var(--vdr-surface);
        border: 1px solid var(--vdr-border);
        border-radius: 14px;
        padding: 18px;
        display: flex;
        flex-direction: column;
        gap: 14px;
        transition: border-color 0.2s ease, transform 0.2s ease;
      }
      .vdr-room-card:hover {
        border-color: var(--vdr-accent);
        transform: translateY(-2px);
      }
      .vdr-room-card-top {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
      }
      .vdr-room-title {
        font-size: 1.04rem;
        font-weight: 700;
        color: var(--vdr-text);
        margin: 0 0 4px 0;
        word-break: break-word;
      }
      .vdr-room-desc {
        font-size: 0.82rem;
        color: var(--vdr-text-muted);
        margin: 0;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .vdr-badges-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .vdr-metrics-row {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
        padding: 10px 12px;
        background: var(--vdr-bg);
        border: 1px solid var(--vdr-border);
        border-radius: 10px;
      }
      .vdr-metric-cell {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .vdr-metric-label {
        font-size: 0.69rem;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--vdr-text-muted);
        font-weight: 600;
      }
      .vdr-metric-val {
        font-size: 0.96rem;
        font-weight: 800;
        color: var(--vdr-text);
      }
      .vdr-room-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: auto;
        padding-top: 4px;
      }

      /* Admin KPI Grid & Tables */
      .vdr-kpi-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
        gap: 14px;
        margin-bottom: 22px;
      }
      .vdr-kpi-card {
        background: var(--vdr-surface);
        border: 1px solid var(--vdr-border);
        border-radius: 14px;
        padding: 16px 18px;
      }
      .vdr-kpi-label {
        font-size: 0.74rem;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--vdr-text-muted);
        font-weight: 700;
        margin-bottom: 6px;
      }
      .vdr-kpi-value {
        font-size: 1.65rem;
        font-weight: 800;
        color: var(--vdr-text);
        line-height: 1.15;
      }
      .vdr-kpi-sub {
        margin-top: 4px;
        font-size: 0.76rem;
        color: var(--vdr-text-muted);
      }

      .vdr-admin-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        margin-bottom: 18px;
      }
      .vdr-search-input {
        padding: 8px 13px;
        border-radius: 10px;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface);
        color: var(--vdr-text);
        font-size: 0.84rem;
        min-width: 220px;
        outline: none;
      }
      .vdr-search-input:focus {
        border-color: var(--vdr-accent);
      }

      .vdr-table-wrap {
        overflow-x: auto;
        border: 1px solid var(--vdr-border);
        border-radius: 12px;
        background: var(--vdr-surface);
      }
      .vdr-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 0.84rem;
        text-align: left;
      }
      .vdr-table th {
        padding: 11px 14px;
        font-size: 0.72rem;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--vdr-text-muted);
        font-weight: 700;
        border-bottom: 1px solid var(--vdr-border);
        background: var(--vdr-surface-2);
        white-space: nowrap;
      }
      .vdr-table td {
        padding: 12px 14px;
        border-bottom: 1px solid var(--vdr-border);
        color: var(--vdr-text);
        vertical-align: middle;
      }
      .vdr-table tr:last-child td {
        border-bottom: none;
      }
      .vdr-table tbody tr:hover {
        background: var(--vdr-accent-soft);
      }

      .vdr-feed-section {
        margin-top: 24px;
      }
      .vdr-feed-title {
        font-size: 1rem;
        font-weight: 700;
        margin: 0 0 12px 0;
        color: var(--vdr-text);
      }

      .vdr-empty {
        text-align: center;
        padding: 36px 20px;
        border: 1px dashed var(--vdr-border);
        border-radius: 14px;
        background: var(--vdr-surface);
        color: var(--vdr-text-muted);
      }
      .vdr-empty h4 {
        margin: 8px 0 6px;
        color: var(--vdr-text);
        font-size: 1.02rem;
      }
      .vdr-empty p {
        margin: 0 auto 14px;
        max-width: 440px;
        font-size: 0.86rem;
      }

      /* Modals */
      .vdr-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 9998;
        background: rgba(6, 9, 19, 0.72);
        backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 18px;
        overflow-y: auto;
      }
      .vdr-modal-card {
        width: 100%;
        max-width: 640px;
        max-height: 90vh;
        overflow-y: auto;
        background: var(--vdr-bg);
        border: 1px solid var(--vdr-border);
        border-radius: 18px;
        padding: 24px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
        color: var(--vdr-text);
        position: relative;
      }
      .vdr-scope.vdr-dark .vdr-modal-card,
      body.quantum-hud-mode .vdr-modal-card {
        background: #0f172a;
      }
      .vdr-modal-card.vdr-modal-wide {
        max-width: 1040px;
      }
      .vdr-modal-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 14px;
        padding-bottom: 14px;
        border-bottom: 1px solid var(--vdr-border);
        margin-bottom: 18px;
      }
      .vdr-modal-head h3 {
        margin: 0 0 4px 0;
        font-size: 1.2rem;
        font-weight: 800;
        color: var(--vdr-text);
      }
      .vdr-modal-close {
        background: var(--vdr-surface-2);
        border: 1px solid var(--vdr-border);
        color: var(--vdr-text);
        width: 34px;
        height: 34px;
        border-radius: 9px;
        font-size: 1.2rem;
        line-height: 1;
        cursor: pointer;
        flex-shrink: 0;
      }
      .vdr-modal-close:hover {
        border-color: var(--vdr-accent);
      }

      /* Form Controls */
      .vdr-form-grid {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .vdr-field-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
      }
      @media (max-width: 640px) {
        .vdr-field-row {
          grid-template-columns: 1fr;
        }
      }
      .vdr-field label {
        display: block;
        font-size: 0.8rem;
        font-weight: 700;
        margin-bottom: 6px;
        color: var(--vdr-text);
      }
      .vdr-input,
      .vdr-select,
      .vdr-textarea {
        width: 100%;
        padding: 10px 12px;
        border-radius: 10px;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface);
        color: var(--vdr-text);
        font-size: 0.86rem;
        outline: none;
        box-sizing: border-box;
      }
      .vdr-input:focus,
      .vdr-select:focus,
      .vdr-textarea:focus {
        border-color: var(--vdr-accent);
      }
      .vdr-doc-checklist {
        max-height: 200px;
        overflow-y: auto;
        border: 1px solid var(--vdr-border);
        border-radius: 10px;
        background: var(--vdr-surface);
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .vdr-doc-option {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 10px;
        border-radius: 8px;
        cursor: pointer;
        border: 1px solid transparent;
        transition: background 0.15s ease;
      }
      .vdr-doc-option:hover {
        background: var(--vdr-accent-soft);
      }
      .vdr-doc-option-left {
        display: flex;
        align-items: center;
        gap: 9px;
        min-width: 0;
      }
      .vdr-doc-option-name {
        font-size: 0.84rem;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .vdr-toggle-row {
        display: flex;
        flex-wrap: wrap;
        gap: 16px;
        padding: 10px 12px;
        border-radius: 10px;
        background: var(--vdr-surface);
        border: 1px solid var(--vdr-border);
      }
      .vdr-checkbox-label {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-size: 0.84rem;
        font-weight: 600;
        cursor: pointer;
        color: var(--vdr-text);
      }
      .vdr-checkbox-label input {
        accent-color: #6366f1;
        width: 16px;
        height: 16px;
      }
      .vdr-alert-error {
        padding: 10px 12px;
        border-radius: 10px;
        background: var(--vdr-danger-soft);
        border: 1px solid rgba(239, 68, 68, 0.35);
        color: var(--vdr-danger);
        font-size: 0.84rem;
        font-weight: 600;
      }

      /* Heatmap Modal Components */
      .vdr-doc-tabs {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: 16px;
      }
      .vdr-doc-tab {
        padding: 7px 13px;
        border-radius: 10px;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface);
        color: var(--vdr-text);
        font-size: 0.82rem;
        font-weight: 600;
        cursor: pointer;
      }
      .vdr-doc-tab.active {
        background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
        color: #ffffff;
        border-color: transparent;
      }

      .vdr-callouts-row {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: 12px;
        margin-bottom: 18px;
      }
      .vdr-callout {
        padding: 13px 15px;
        border-radius: 12px;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface);
      }
      .vdr-callout-hot {
        border-color: rgba(239, 68, 68, 0.38);
        background: linear-gradient(135deg, rgba(245, 158, 11, 0.08), rgba(239, 68, 68, 0.1));
      }
      .vdr-callout-dropoff {
        border-color: rgba(59, 130, 246, 0.35);
        background: linear-gradient(135deg, rgba(59, 130, 246, 0.08), rgba(99, 102, 241, 0.08));
      }
      .vdr-callout-title {
        font-size: 0.74rem;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        font-weight: 800;
        color: var(--vdr-text-muted);
        margin-bottom: 4px;
      }
      .vdr-callout-body {
        font-size: 0.9rem;
        font-weight: 700;
        color: var(--vdr-text);
      }
      .vdr-callout-sub {
        margin-top: 3px;
        font-size: 0.78rem;
        color: var(--vdr-text-muted);
      }

      .vdr-heat-legend {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        margin-bottom: 10px;
        font-size: 0.78rem;
        color: var(--vdr-text-muted);
      }
      .vdr-legend-bar {
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }
      .vdr-legend-gradient {
        width: 120px;
        height: 8px;
        border-radius: 999px;
        background: linear-gradient(90deg, rgba(59,130,246,0.9) 0%, #f59e0b 50%, #ef4444 100%);
      }

      /* Bar Strip */
      .vdr-bar-strip {
        display: flex;
        align-items: flex-end;
        gap: 6px;
        height: 92px;
        padding: 12px 12px 6px;
        border-radius: 12px;
        border: 1px solid var(--vdr-border);
        background: var(--vdr-surface);
        margin-bottom: 14px;
        overflow-x: auto;
      }
      .vdr-bar-col {
        flex: 1 0 28px;
        max-width: 52px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-end;
        height: 100%;
        gap: 4px;
      }
      .vdr-bar-fill {
        width: 100%;
        border-radius: 5px 5px 2px 2px;
        min-height: 6px;
        transition: height 0.25s ease;
      }
      .vdr-bar-lbl {
        font-size: 0.68rem;
        font-weight: 700;
        color: var(--vdr-text-muted);
      }

      /* Page-by-Page Heatmap Grid */
      .vdr-heatmap-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));
        gap: 10px;
        margin-bottom: 22px;
      }
      .vdr-heat-cell {
        border-radius: 12px;
        padding: 10px 11px;
        border: 1px solid;
        display: flex;
        flex-direction: column;
        gap: 4px;
        transition: transform 0.16s ease;
      }
      .vdr-heat-cell:hover {
        transform: translateY(-2px);
      }
      .vdr-heat-cell-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-weight: 800;
        font-size: 0.85rem;
      }
      .vdr-heat-score-pill {
        font-size: 0.68rem;
        font-weight: 800;
        padding: 2px 6px;
        border-radius: 999px;
        color: #ffffff;
      }
      .vdr-heat-stat {
        font-size: 0.74rem;
        color: var(--vdr-text);
        display: flex;
        justify-content: space-between;
      }
      .vdr-heat-stat span:first-child {
        color: var(--vdr-text-muted);
      }

      .vdr-page-chip {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        padding: 2px 6px;
        border-radius: 6px;
        font-size: 0.7rem;
        font-weight: 700;
        border: 1px solid var(--vdr-border);
        margin: 2px 3px 2px 0;
      }

      .vdr-section-subhead {
        font-size: 0.92rem;
        font-weight: 800;
        margin: 18px 0 10px;
        color: var(--vdr-text);
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      /* Toasts */
      .vdr-toast-container {
        position: fixed;
        bottom: 22px;
        right: 22px;
        z-index: 10050;
        display: flex;
        flex-direction: column;
        gap: 8px;
        pointer-events: none;
      }
      .vdr-toast {
        padding: 11px 16px;
        border-radius: 10px;
        font-size: 0.84rem;
        font-weight: 600;
        color: #ffffff;
        background: #1e293b;
        border: 1px solid rgba(148, 163, 184, 0.25);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
        transition: opacity 0.24s ease, transform 0.24s ease;
      }
      .vdr-toast-success { border-left: 4px solid #10b981; }
      .vdr-toast-error { border-left: 4px solid #ef4444; }
      .vdr-toast-info { border-left: 4px solid #3b82f6; }
      .vdr-toast-out {
        opacity: 0;
        transform: translateY(8px);
      }
    `;
    document.head.appendChild(style);
  }

  // ─── API Helpers ───────────────────────────────────────────────
  function getAdminHeaders() {
    let token = null;
    try {
      token = sessionStorage.getItem('vault_admin_token');
    } catch (_) {}
    return token ? { 'X-Admin-Token': token } : {};
  }

  async function apiFetch(url, options = {}, context = 'user') {
    const headers = { ...(options.headers || {}) };
    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (context === 'admin') {
      Object.assign(headers, getAdminHeaders());
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers
    });

    let data = null;
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      data = await res.json().catch(() => null);
    } else {
      const text = await res.text().catch(() => '');
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_) {
        data = { message: text };
      }
    }

    if (!res.ok) {
      const errMsg = (data && (data.error || data.message)) || `Request failed (${res.status})`;
      const err = new Error(errMsg);
      err.status = res.status;
      throw err;
    }
    return data || {};
  }

  // ─── Data Normalization ────────────────────────────────────────
  function normalizeRoom(r) {
    if (!r || typeof r !== 'object') return null;
    const slug = r.slug || r.id || '';
    const docs = Array.isArray(r.documents) ? r.documents : [];
    const docCount = Number(
      r.docCount !== undefined ? r.docCount :
      r.documentCount !== undefined ? r.documentCount :
      docs.length
    ) || 0;
    const views = Number(r.totalViews !== undefined ? r.totalViews : r.views) || 0;
    const uniqueViewers = Number(
      r.uniqueRecipients !== undefined ? r.uniqueRecipients :
      r.uniqueViewers !== undefined ? r.uniqueViewers :
      r.uniqueVisitors
    ) || 0;
    const avgReadSec = Number(
      r.avgReadSeconds !== undefined ? r.avgReadSeconds :
      r.avgReadTimeSeconds !== undefined ? r.avgReadTimeSeconds :
      r.avgDwellSeconds !== undefined ? r.avgDwellSeconds :
      r.avgReadTime !== undefined ? r.avgReadTime : 0
    ) || 0;
    const ndaCount = Number(r.ndaSignaturesCount !== undefined ? r.ndaSignaturesCount : r.ndaCount) || 0;

    return {
      ...r,
      slug,
      title: r.title || 'Untitled Data Room',
      description: r.description || '',
      docCount,
      requireNda: Boolean(r.requireNda),
      hasPasscode: Boolean(r.requiresPasscode || r.hasPasscode || r.passcodeProtected || r.passcodeHash || r.passcode),
      allowDownloads: r.allowDownload !== undefined ? Boolean(r.allowDownload) : Boolean(r.allowDownloads),
      watermarkDownloads: Boolean(r.watermarkDownloads),
      views,
      uniqueViewers,
      avgReadSec,
      ndaCount,
      ownerEmail: r.ownerEmail || r.createdByEmail || r.userEmail || r.owner || '',
      expiryInfo: getExpiryInfo(r)
    };
  }

  function normalizeAvailableDoc(d) {
    if (!d || typeof d !== 'object') return null;
    const docKey = d.docKey || d.id || d.docId || d.storedFilename || d.filename || '';
    const label = d.originalName || d.title || d.name || d.filename || docKey;
    return {
      id: docKey,
      docKey,
      filename: d.filename || d.storedFilename || docKey,
      storedFilename: d.storedFilename || d.filename || '',
      originalName: d.originalName || d.title || d.name || label,
      label,
      category: d.category || '',
      visibility: d.visibility || (d.source === 'public' ? 'public' : 'private'),
      source: d.source || (d.visibility === 'public' ? 'public' : 'private'),
      size: Number(d.size || d.fileSize || 0) || 0
    };
  }

  function normalizeDocHeatmap(doc, fallbackTitle) {
    const rawPages = Array.isArray(doc.pages) ? doc.pages :
      Array.isArray(doc.pageHeatmap) ? doc.pageHeatmap :
      Array.isArray(doc.heatmap) ? doc.heatmap : [];

    const maxSeconds = rawPages.reduce((m, p) => {
      const val = Number(
        p.avgTimeSec !== undefined ? p.avgTimeSec :
        p.avgSeconds !== undefined ? p.avgSeconds :
        p.totalTimeSec !== undefined ? p.totalTimeSec : p.totalSeconds
      ) || 0;
      return val > m ? val : m;
    }, 0);

    const pages = rawPages.map((p, idx) => {
      const pageNumber = Number(p.pageNumber || p.page || (idx + 1)) || (idx + 1);
      const views = Number(p.views !== undefined ? p.views : p.viewCount) || 0;
      const totalSeconds = Number(
        p.totalTimeSec !== undefined ? p.totalTimeSec :
        p.totalSeconds !== undefined ? p.totalSeconds :
        p.totalTimeSeconds
      ) || 0;
      const avgSeconds = Number(
        p.avgTimeSec !== undefined ? p.avgTimeSec :
        p.avgSeconds !== undefined ? p.avgSeconds :
        (views > 0 ? totalSeconds / views : totalSeconds)
      ) || 0;
      let heatScore = p.heatScore !== undefined ? Number(p.heatScore) : null;
      if (heatScore === null || Number.isNaN(heatScore)) {
        const basis = avgSeconds || totalSeconds;
        heatScore = maxSeconds > 0 ? Math.round((basis / maxSeconds) * 100) : 0;
      }
      heatScore = Math.max(0, Math.min(100, Math.round(heatScore)));
      return {
        page: pageNumber,
        views,
        totalSeconds,
        avgSeconds,
        heatScore
      };
    }).sort((a, b) => a.page - b.page);

    return {
      docKey: doc.docKey || doc.docId || doc.id || doc.filename || '',
      docId: doc.docKey || doc.docId || doc.id || doc.filename || '',
      title: doc.originalName || doc.title || doc.name || doc.filename || fallbackTitle || 'Document',
      totalPages: Number(doc.totalPages || doc.pageCount || pages.length) || pages.length,
      totalViews: Number(doc.totalViews || doc.views || 0),
      hottestPage: doc.hottestPage || null,
      dropOff: doc.dropOff || doc.dropoff || doc.dropOffSummary || null,
      pages
    };
  }

  function computeHottestAndDropoff(doc) {
    const pages = doc.pages || [];
    if (!pages.length) {
      return {
        hottestText: 'No page telemetry recorded yet',
        hottestSub: 'Share the room link to start collecting page-by-page dwell heatmaps.',
        dropoffText: 'Drop-off analysis pending first view',
        dropoffSub: 'Requires at least 1 page view session.'
      };
    }

    let hottest = pages[0];
    for (const p of pages) {
      if (p.heatScore > hottest.heatScore || (p.heatScore === hottest.heatScore && p.avgSeconds > hottest.avgSeconds)) {
        hottest = p;
      }
    }
    if (doc.hottestPage && typeof doc.hottestPage === 'object' && doc.hottestPage.page) {
      const matched = pages.find(p => p.page === Number(doc.hottestPage.page));
      if (matched) hottest = matched;
    }

    const hottestText = `P${hottest.page} — Score ${hottest.heatScore}/100`;
    const hottestSub = `${formatDuration(hottest.avgSeconds)} avg dwell · ${formatDuration(hottest.totalSeconds)} total · ${hottest.views} views`;

    let dropoffText = '';
    let dropoffSub = '';
    if (typeof doc.dropOff === 'string' && doc.dropOff.trim()) {
      dropoffText = doc.dropOff;
    } else if (doc.dropOff && typeof doc.dropOff === 'object' && doc.dropOff.summary) {
      dropoffText = doc.dropOff.summary;
      dropoffSub = doc.dropOff.detail || '';
    } else {
      const firstViews = pages[0].views || 0;
      const lastPage = pages[pages.length - 1];
      const lastViews = lastPage.views || 0;
      if (firstViews <= 0) {
        dropoffText = 'No reader progression data yet';
        dropoffSub = 'Readers have not opened P1 yet.';
      } else {
        const completionPct = Math.round((lastViews / firstViews) * 100);
        let steepestDrop = 0;
        let dropFromPage = 1;
        for (let i = 1; i < pages.length; i++) {
          const prev = pages[i - 1].views || 0;
          const curr = pages[i].views || 0;
          if (prev > 0 && prev - curr > steepestDrop) {
            steepestDrop = prev - curr;
            dropFromPage = pages[i - 1].page;
          }
        }
        dropoffText = `${completionPct}% full read-through (P1 → P${lastPage.page})`;
        dropoffSub = steepestDrop > 0
          ? `Largest reader drop-off after P${dropFromPage} (-${steepestDrop} viewer${steepestDrop === 1 ? '' : 's'}).`
          : `Consistent retention across all ${pages.length} pages.`;
      }
    }

    return { hottestText, hottestSub, dropoffText, dropoffSub };
  }

  // ─── Modal Management ──────────────────────────────────────────
  function getOrCreateModalRoot() {
    let root = document.getElementById(MODAL_ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = MODAL_ROOT_ID;
      document.body.appendChild(root);
    }
    root.className = state.activeContext === 'admin' ? 'vdr-scope vdr-dark' : 'vdr-scope';
    return root;
  }

  function closeModal() {
    state.activeModalMode = null;
    const root = document.getElementById(MODAL_ROOT_ID);
    if (root) root.innerHTML = '';
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.activeModalMode) {
      closeModal();
    }
  });

  // ─── Create Data Room Modal ────────────────────────────────────
  async function openCreateModal(context) {
    state.activeContext = context;
    state.activeModalMode = 'create';
    state.availableDocs = [];
    state.availableDocsLoading = true;
    renderCreateModal();

    try {
      const data = await apiFetch('/api/vdr/available-docs', { method: 'GET' }, context);
      const rawList = data.documents || data.docs || data.files || (Array.isArray(data) ? data : []);
      state.availableDocs = rawList.map(normalizeAvailableDoc).filter(Boolean);
    } catch (err) {
      showToast(err.message || 'Failed to load available PDFs', 'error');
    } finally {
      state.availableDocsLoading = false;
      if (state.activeModalMode === 'create') {
        renderCreateModal();
      }
    }
  }

  function renderCreateModal() {
    const root = getOrCreateModalRoot();
    const docsHtml = state.availableDocsLoading
      ? `<div style="padding:18px; text-align:center; font-size:0.85rem; color:var(--vdr-text-muted);">Loading available PDFs...</div>`
      : state.availableDocs.length === 0
        ? `<div style="padding:18px; text-align:center; font-size:0.85rem; color:var(--vdr-text-muted);">No PDFs available. Upload a PDF first.</div>`
        : state.availableDocs.map((doc, idx) => `
          <label class="vdr-doc-option" for="vdr-doc-chk-${idx}">
            <div class="vdr-doc-option-left">
              <input type="checkbox" class="vdr-create-doc-chk" id="vdr-doc-chk-${idx}" value="${escapeHtml(doc.id)}" data-idx="${idx}" style="accent-color:#6366f1;">
              <span class="vdr-doc-option-name">${escapeHtml(doc.label)}</span>
            </div>
            <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
              ${doc.category ? `<span class="vdr-badge">${escapeHtml(doc.category)}</span>` : ''}
              <span class="vdr-badge ${doc.visibility === 'public' ? 'vdr-badge-success' : 'vdr-badge-warn'}">${escapeHtml(doc.visibility)}</span>
              ${doc.size ? `<span style="font-size:0.74rem; color:var(--vdr-text-muted);">${escapeHtml(formatBytes(doc.size))}</span>` : ''}
            </div>
          </label>
        `).join('');

    root.innerHTML = `
      <div class="vdr-modal-backdrop" id="vdr-modal-backdrop">
        <div class="vdr-modal-card" role="dialog" aria-modal="true" aria-labelledby="vdr-create-modal-title">
          <div class="vdr-modal-head">
            <div>
              <h3 id="vdr-create-modal-title">Create Virtual Data Room</h3>
              <p class="vdr-subtitle">Bundle encrypted PDFs with NDA gating, passcodes, and page-level heatmaps.</p>
            </div>
            <button type="button" class="vdr-modal-close" id="vdr-modal-close-btn" aria-label="Close">&times;</button>
          </div>

          <form id="vdr-create-form" class="vdr-form-grid">
            <div id="vdr-create-error" class="vdr-alert-error" style="display:none;"></div>

            <div class="vdr-field">
              <label for="vdr-input-title">Data Room Title *</label>
              <input type="text" id="vdr-input-title" class="vdr-input" placeholder="e.g., Series A Investor Diligence Room" required maxlength="140">
            </div>

            <div class="vdr-field">
              <label for="vdr-input-desc">Description (Optional)</label>
              <textarea id="vdr-input-desc" class="vdr-textarea" rows="2" placeholder="Brief summary or instructions for recipients..."></textarea>
            </div>

            <div class="vdr-field">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                <label style="margin:0;">Select PDF Documents *</label>
                <div style="display:flex; gap:8px;">
                  <button type="button" class="vdr-btn vdr-btn-sm" id="vdr-select-all-docs">Select All</button>
                  <button type="button" class="vdr-btn vdr-btn-sm" id="vdr-clear-all-docs">Clear</button>
                </div>
              </div>
              <div class="vdr-doc-checklist" id="vdr-doc-checklist">${docsHtml}</div>
            </div>

            <div class="vdr-field-row">
              <div class="vdr-field">
                <label for="vdr-input-passcode">Optional Passcode</label>
                <input type="password" id="vdr-input-passcode" class="vdr-input" placeholder="Leave blank for open room link" autocomplete="new-password">
              </div>
              <div class="vdr-field">
                <label for="vdr-input-expiry">Expiration</label>
                <select id="vdr-input-expiry" class="vdr-select">
                  <option value="24h">24 Hours</option>
                  <option value="7d" selected>7 Days</option>
                  <option value="30d">30 Days</option>
                  <option value="never">Never Expires</option>
                </select>
              </div>
            </div>

            <div class="vdr-toggle-row">
              <label class="vdr-checkbox-label">
                <input type="checkbox" id="vdr-chk-nda" checked>
                <span>Require NDA Acceptance</span>
              </label>
              <label class="vdr-checkbox-label">
                <input type="checkbox" id="vdr-chk-download" checked>
                <span>Allow Downloads</span>
              </label>
              <label class="vdr-checkbox-label">
                <input type="checkbox" id="vdr-chk-watermark" checked>
                <span>Watermark Downloads</span>
              </label>
            </div>

            <div class="vdr-field" id="vdr-nda-text-wrap">
              <label for="vdr-input-nda-text">Customizable NDA Agreement Text</label>
              <textarea id="vdr-input-nda-text" class="vdr-textarea" rows="4">${escapeHtml(DEFAULT_NDA_TEXT)}</textarea>
            </div>

            <div style="display:flex; justify-content:flex-end; gap:10px; padding-top:6px;">
              <button type="button" class="vdr-btn" id="vdr-create-cancel-btn">Cancel</button>
              <button type="submit" class="vdr-btn vdr-btn-primary" id="vdr-create-submit-btn">Create Data Room</button>
            </div>
          </form>
        </div>
      </div>
    `;

    document.getElementById('vdr-modal-close-btn').addEventListener('click', closeModal);
    document.getElementById('vdr-create-cancel-btn').addEventListener('click', closeModal);
    document.getElementById('vdr-modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'vdr-modal-backdrop') closeModal();
    });

    const ndaChk = document.getElementById('vdr-chk-nda');
    const ndaWrap = document.getElementById('vdr-nda-text-wrap');
    ndaChk.addEventListener('change', () => {
      ndaWrap.style.display = ndaChk.checked ? 'block' : 'none';
    });

    const selectAllBtn = document.getElementById('vdr-select-all-docs');
    const clearAllBtn = document.getElementById('vdr-clear-all-docs');
    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', () => {
        root.querySelectorAll('.vdr-create-doc-chk').forEach(c => { c.checked = true; });
      });
    }
    if (clearAllBtn) {
      clearAllBtn.addEventListener('click', () => {
        root.querySelectorAll('.vdr-create-doc-chk').forEach(c => { c.checked = false; });
      });
    }

    document.getElementById('vdr-create-form').addEventListener('submit', handleCreateSubmit);
  }

  async function handleCreateSubmit(e) {
    e.preventDefault();
    const errBox = document.getElementById('vdr-create-error');
    const submitBtn = document.getElementById('vdr-create-submit-btn');
    errBox.style.display = 'none';

    const title = document.getElementById('vdr-input-title').value.trim();
    const description = document.getElementById('vdr-input-desc').value.trim();
    const passcode = document.getElementById('vdr-input-passcode').value;
    const expiry = document.getElementById('vdr-input-expiry').value;
    const requireNda = document.getElementById('vdr-chk-nda').checked;
    const allowDownloads = document.getElementById('vdr-chk-download').checked;
    const watermarkDownloads = document.getElementById('vdr-chk-watermark').checked;
    const ndaText = document.getElementById('vdr-input-nda-text').value.trim();

    const selectedDocs = [];
    document.querySelectorAll('.vdr-create-doc-chk:checked').forEach((chk) => {
      const idx = Number(chk.getAttribute('data-idx'));
      if (state.availableDocs[idx]) {
        selectedDocs.push(state.availableDocs[idx]);
      }
    });

    if (!title) {
      errBox.textContent = 'Please provide a Data Room title.';
      errBox.style.display = 'block';
      return;
    }
    if (selectedDocs.length === 0) {
      errBox.textContent = 'Please select at least one PDF document.';
      errBox.style.display = 'block';
      return;
    }

    let expiresAt = null;
    if (expiry === '24h') expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    else if (expiry === '7d') expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    else if (expiry === '30d') expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

    const payload = {
      title,
      description,
      documents: selectedDocs.map(d => ({
        docKey: d.docKey,
        originalName: d.originalName || d.label,
        category: d.category
      })),
      requireNda,
      ndaText: requireNda ? (ndaText || DEFAULT_NDA_TEXT) : '',
      passcode: passcode ? passcode.trim() : '',
      expiry,
      expiresAt,
      allowDownload: allowDownloads,
      watermarkDownloads
    };

    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating Room...';

    try {
      const created = await apiFetch('/api/vdr/rooms', {
        method: 'POST',
        body: JSON.stringify(payload)
      }, state.activeContext);

      const createdRoom = created.room || created;
      closeModal();
      showToast('Data Room created!', 'success');
      if (createdRoom && createdRoom.slug) {
        copyRoomLink(createdRoom.slug);
      }

      if (state.activeContext === 'admin') {
        await refreshAdminOverview();
      } else {
        await loadDashboardRooms();
      }
    } catch (err) {
      errBox.textContent = err.message || 'Failed to create Data Room.';
      errBox.style.display = 'block';
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create Data Room';
      }
    }
  }

  // ─── Page-Level Heatmap Analytics Modal ────────────────────────
  async function openHeatmapModal(slug, context) {
    state.activeContext = context;
    state.activeModalMode = 'heatmap';
    state.heatmapSlug = slug;
    state.heatmapData = null;
    state.selectedDocIndex = 0;

    renderHeatmapModalLoading(slug);

    try {
      const data = await apiFetch(
        `/api/vdr/rooms/${encodeURIComponent(slug)}/analytics`,
        { method: 'GET' },
        context
      );
      state.heatmapData = data;
      if (state.activeModalMode === 'heatmap' && state.heatmapSlug === slug) {
        renderHeatmapModal();
      }
    } catch (err) {
      if (state.activeModalMode === 'heatmap') {
        renderHeatmapModalError(slug, err.message || 'Unable to load room analytics.');
      }
    }
  }

  function renderHeatmapModalLoading(slug) {
    const root = getOrCreateModalRoot();
    root.innerHTML = `
      <div class="vdr-modal-backdrop" id="vdr-modal-backdrop">
        <div class="vdr-modal-card vdr-modal-wide" role="dialog" aria-modal="true">
          <div class="vdr-modal-head">
            <div>
              <h3>Page-Level Heatmap Analytics</h3>
              <p class="vdr-subtitle">/room/${escapeHtml(slug)}</p>
            </div>
            <button type="button" class="vdr-modal-close" id="vdr-modal-close-btn">&times;</button>
          </div>
          <div style="padding:48px 20px; text-align:center; color:var(--vdr-text-muted);">
            Loading page heatmaps, viewer sessions, and NDA ledger...
          </div>
        </div>
      </div>
    `;
    document.getElementById('vdr-modal-close-btn').addEventListener('click', closeModal);
    document.getElementById('vdr-modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'vdr-modal-backdrop') closeModal();
    });
  }

  function renderHeatmapModalError(slug, message) {
    const root = getOrCreateModalRoot();
    root.innerHTML = `
      <div class="vdr-modal-backdrop" id="vdr-modal-backdrop">
        <div class="vdr-modal-card vdr-modal-wide" role="dialog" aria-modal="true">
          <div class="vdr-modal-head">
            <div>
              <h3>Page-Level Heatmap Analytics</h3>
              <p class="vdr-subtitle">/room/${escapeHtml(slug)}</p>
            </div>
            <button type="button" class="vdr-modal-close" id="vdr-modal-close-btn">&times;</button>
          </div>
          <div class="vdr-alert-error">${escapeHtml(message)}</div>
        </div>
      </div>
    `;
    document.getElementById('vdr-modal-close-btn').addEventListener('click', closeModal);
    document.getElementById('vdr-modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'vdr-modal-backdrop') closeModal();
    });
  }

  function renderHeatmapModal() {
    const root = getOrCreateModalRoot();
    const raw = state.heatmapData || {};
    const room = normalizeRoom(raw.room || { slug: state.heatmapSlug, title: raw.title || state.heatmapSlug });
    const summary = raw.summary || raw.stats || {};

    const rawDocs = Array.isArray(raw.documentsAnalytics) ? raw.documentsAnalytics :
      Array.isArray(raw.documents) ? raw.documents :
      Array.isArray(raw.docs) ? raw.docs :
      Array.isArray(raw.documentAnalytics) ? raw.documentAnalytics : [];
    const docs = rawDocs.map((d, idx) => normalizeDocHeatmap(d, `Document ${idx + 1}`));

    if (state.selectedDocIndex >= docs.length) {
      state.selectedDocIndex = 0;
    }
    const activeDoc = docs[state.selectedDocIndex] || null;

    const totalViews = summary.totalViews !== undefined ? summary.totalViews : room.views;
    const uniqueViewers = summary.uniqueRecipients !== undefined ? summary.uniqueRecipients :
      summary.uniqueViewers !== undefined ? summary.uniqueViewers : room.uniqueViewers;
    const avgReadSec = summary.avgReadSeconds !== undefined ? summary.avgReadSeconds :
      summary.avgReadTimeSeconds !== undefined ? summary.avgReadTimeSeconds :
      summary.avgDwellSeconds !== undefined ? summary.avgDwellSeconds : room.avgReadSec;

    const sessions = Array.isArray(raw.sessions) ? raw.sessions :
      Array.isArray(raw.recipientSessions) ? raw.recipientSessions :
      Array.isArray(raw.visitors) ? raw.visitors : [];

    const ndaLedger = Array.isArray(raw.ndaAcceptances) ? raw.ndaAcceptances :
      Array.isArray(raw.ndaSignatures) ? raw.ndaSignatures :
      Array.isArray(raw.ndaLedger) ? raw.ndaLedger : [];

    const docTabsHtml = docs.length > 0
      ? `<div class="vdr-doc-tabs">
          ${docs.map((d, i) => `
            <button type="button" class="vdr-doc-tab ${i === state.selectedDocIndex ? 'active' : ''}" data-doc-tab="${i}">
              📄 ${escapeHtml(d.title)} (${d.pages.length}p)
            </button>
          `).join('')}
        </div>`
      : `<div class="vdr-empty" style="margin-bottom:18px;">No document page telemetry available yet for this room.</div>`;

    let docDetailHtml = '';
    if (activeDoc) {
      const insights = computeHottestAndDropoff(activeDoc);
      const pages = activeDoc.pages;
      const maxBarMetric = pages.reduce((m, p) => Math.max(m, p.heatScore || 0, p.avgSeconds || 0), 1);

      const barStripHtml = pages.length > 0
        ? `<div class="vdr-bar-strip" aria-label="Page dwell intensity bar strip">
            ${pages.map((p) => {
              const colors = getHeatColors(p.heatScore);
              const basis = p.heatScore > 0 ? p.heatScore : Math.round((p.avgSeconds / maxBarMetric) * 100);
              const heightPct = Math.max(10, Math.min(100, basis));
              return `
                <div class="vdr-bar-col" title="P${p.page}: ${p.heatScore}/100 · ${formatDuration(p.avgSeconds)} avg · ${p.views} views">
                  <div class="vdr-bar-fill" style="height:${heightPct}%; background:${colors.solid};"></div>
                  <span class="vdr-bar-lbl">P${p.page}</span>
                </div>
              `;
            }).join('')}
          </div>`
        : '';

      const heatmapGridHtml = pages.length > 0
        ? `<div class="vdr-heatmap-grid">
            ${pages.map((p) => {
              const colors = getHeatColors(p.heatScore);
              return `
                <div class="vdr-heat-cell" style="background:${colors.bg}; border-color:${colors.border}; box-shadow:0 2px 10px ${colors.glow};">
                  <div class="vdr-heat-cell-top">
                    <span>P${p.page}</span>
                    <span class="vdr-heat-score-pill" style="background:${colors.solid};">${p.heatScore}</span>
                  </div>
                  <div class="vdr-heat-stat"><span>Avg</span><strong>${escapeHtml(formatDuration(p.avgSeconds))}</strong></div>
                  <div class="vdr-heat-stat"><span>Total</span><strong>${escapeHtml(formatDuration(p.totalSeconds))}</strong></div>
                  <div class="vdr-heat-stat"><span>Views</span><strong>${p.views}</strong></div>
                </div>
              `;
            }).join('')}
          </div>`
        : `<div class="vdr-empty" style="margin-bottom:18px;">No page views recorded for ${escapeHtml(activeDoc.title)} yet.</div>`;

      docDetailHtml = `
        <div class="vdr-callouts-row">
          <div class="vdr-callout vdr-callout-hot">
            <div class="vdr-callout-title">🔥 Hottest Page</div>
            <div class="vdr-callout-body">${escapeHtml(insights.hottestText)}</div>
            <div class="vdr-callout-sub">${escapeHtml(insights.hottestSub)}</div>
          </div>
          <div class="vdr-callout vdr-callout-dropoff">
            <div class="vdr-callout-title">📉 Drop-off Summary</div>
            <div class="vdr-callout-body">${escapeHtml(insights.dropoffText)}</div>
            <div class="vdr-callout-sub">${escapeHtml(insights.dropoffSub)}</div>
          </div>
        </div>

        <div class="vdr-heat-legend">
          <span><strong>Page-by-Page Heatmap</strong> (${escapeHtml(activeDoc.title)})</span>
          <div class="vdr-legend-bar">
            <span>0 Cool</span>
            <span class="vdr-legend-gradient"></span>
            <span>100 Hot</span>
          </div>
        </div>

        ${barStripHtml}
        ${heatmapGridHtml}
      `;
    }

    const sessionsRowsHtml = sessions.length === 0
      ? `<tr><td colspan="6" style="text-align:center; color:var(--vdr-text-muted); padding:20px;">No recipient sessions recorded yet.</td></tr>`
      : sessions.map((s) => {
          const visitor = s.visitorName || s.viewerName || s.visitor || s.name || 'Anonymous Visitor';
          const email = s.visitorEmail || s.viewerEmail || s.email || '—';
          const ip = s.ip || s.ipAddress || '—';
          const geo = formatGeo(s.geo, s);
          const totalTimeSec =
            s.totalTimeSec !== undefined ? s.totalTimeSec :
            s.totalTimeSeconds !== undefined ? s.totalTimeSeconds :
            s.totalDurationMs !== undefined ? Number(s.totalDurationMs) / 1000 :
            (s.totalSeconds !== undefined ? s.totalSeconds : (s.durationSeconds || 0));
          const totalTime = formatDuration(totalTimeSec);

          let chipsHtml = '';
          let pagesViewedCount = s.pagesViewedCount !== undefined ? s.pagesViewedCount : 0;
          const activeDocKey = activeDoc ? activeDoc.docKey : '';

          if (s.pageDurations && typeof s.pageDurations === 'object') {
            const docMap = activeDocKey && s.pageDurations[activeDocKey]
              ? s.pageDurations[activeDocKey]
              : (Object.values(s.pageDurations)[0] || {});
            const entries = Object.entries(docMap).sort((a, b) => Number(a[0]) - Number(b[0]));
            if (!pagesViewedCount) pagesViewedCount = entries.length;
            chipsHtml = entries.map(([pNum, ms]) => {
              const sec = Number(ms) / 1000;
              const c = getHeatColors(Math.min(100, Math.round(sec * 2)));
              return `<span class="vdr-page-chip" style="background:${c.bg}; border-color:${c.border};">P${escapeHtml(pNum)}: ${escapeHtml(formatDuration(sec))}</span>`;
            }).join('');
          } else {
            const breakdownRaw = s.perPage || s.pageBreakdown || s.pages || s.pagesVisited || [];
            if (Array.isArray(breakdownRaw)) {
              const filtered = activeDocKey
                ? breakdownRaw.filter(item => !item.docKey || item.docKey === activeDocKey)
                : breakdownRaw;
              if (!pagesViewedCount) pagesViewedCount = filtered.length;
              chipsHtml = filtered.map((item) => {
                const pNum = item.pageNumber || item.page || '?';
                const sec = item.durationMs !== undefined ? Number(item.durationMs) / 1000 :
                  (item.seconds !== undefined ? item.seconds : (item.dwellSeconds || item.totalSeconds || 0));
                const c = getHeatColors(Math.min(100, Math.round((Number(sec) || 0) * 2)));
                return `<span class="vdr-page-chip" style="background:${c.bg}; border-color:${c.border};">P${escapeHtml(pNum)}: ${escapeHtml(formatDuration(sec))}</span>`;
              }).join('');
            } else if (breakdownRaw && typeof breakdownRaw === 'object') {
              const entries = Object.entries(breakdownRaw).sort((a, b) => Number(a[0]) - Number(b[0]));
              if (!pagesViewedCount) pagesViewedCount = entries.length;
              chipsHtml = entries.map(([pNum, sec]) => {
                const c = getHeatColors(Math.min(100, Math.round((Number(sec) || 0) * 2)));
                return `<span class="vdr-page-chip" style="background:${c.bg}; border-color:${c.border};">P${escapeHtml(pNum)}: ${escapeHtml(formatDuration(sec))}</span>`;
              }).join('');
            }
          }

          return `
            <tr>
              <td><strong>${escapeHtml(visitor)}</strong></td>
              <td>${escapeHtml(email)}</td>
              <td>
                <div style="font-family:monospace; font-size:0.78rem;">${escapeHtml(ip)}</div>
                <div style="font-size:0.75rem; color:var(--vdr-text-muted);">${escapeHtml(geo)}</div>
              </td>
              <td><strong>${escapeHtml(totalTime)}</strong></td>
              <td>${escapeHtml(String(pagesViewedCount))}</td>
              <td>${chipsHtml || '<span style="color:var(--vdr-text-muted);">—</span>'}</td>
            </tr>
          `;
        }).join('');

    const ndaRowsHtml = ndaLedger.length === 0
      ? `<tr><td colspan="5" style="text-align:center; color:var(--vdr-text-muted); padding:20px;">No NDA signatures recorded yet.</td></tr>`
      : ndaLedger.map((sig) => {
          const name = sig.visitorName || sig.name || sig.signerName || '—';
          const email = sig.visitorEmail || sig.email || sig.signerEmail || '—';
          const ip = sig.ip || sig.ipAddress || '—';
          const geo = formatGeo(sig.geo, sig);
          const acceptedAt = formatDateTime(sig.acceptedAt || sig.signedAt || sig.timestamp);
          return `
            <tr>
              <td><strong>${escapeHtml(name)}</strong></td>
              <td>${escapeHtml(email)}</td>
              <td style="font-family:monospace; font-size:0.78rem;">${escapeHtml(ip)}</td>
              <td>${escapeHtml(geo)}</td>
              <td>${escapeHtml(acceptedAt)}</td>
            </tr>
          `;
        }).join('');

    root.innerHTML = `
      <div class="vdr-modal-backdrop" id="vdr-modal-backdrop">
        <div class="vdr-modal-card vdr-modal-wide" role="dialog" aria-modal="true" aria-labelledby="vdr-heatmap-modal-title">
          <div class="vdr-modal-head">
            <div>
              <h3 id="vdr-heatmap-modal-title">📊 ${escapeHtml(room.title)} — Page-Level Heatmaps</h3>
              <p class="vdr-subtitle">
                <code>/room/${escapeHtml(room.slug)}</code> · ${totalViews} views · ${uniqueViewers} unique viewers · Avg read ${escapeHtml(formatDuration(avgReadSec))}
              </p>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <button type="button" class="vdr-btn vdr-btn-sm" id="vdr-heatmap-copy-btn">Copy Link</button>
              <button type="button" class="vdr-modal-close" id="vdr-modal-close-btn" aria-label="Close">&times;</button>
            </div>
          </div>

          ${docTabsHtml}
          ${docDetailHtml}

          <div class="vdr-section-subhead">
            <span>Recipient Sessions (${sessions.length})</span>
          </div>
          <div class="vdr-table-wrap">
            <table class="vdr-table">
              <thead>
                <tr>
                  <th>Visitor</th>
                  <th>Email</th>
                  <th>IP &amp; Geo</th>
                  <th>Total Time</th>
                  <th>Pages Viewed</th>
                  <th>Per-Page Breakdown</th>
                </tr>
              </thead>
              <tbody>${sessionsRowsHtml}</tbody>
            </table>
          </div>

          <div class="vdr-section-subhead">
            <span>Signed NDA Audit Ledger (${ndaLedger.length})</span>
          </div>
          <div class="vdr-table-wrap">
            <table class="vdr-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>IP</th>
                  <th>Geo</th>
                  <th>Accepted At</th>
                </tr>
              </thead>
              <tbody>${ndaRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    document.getElementById('vdr-modal-close-btn').addEventListener('click', closeModal);
    document.getElementById('vdr-heatmap-copy-btn').addEventListener('click', () => copyRoomLink(room.slug));
    document.getElementById('vdr-modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'vdr-modal-backdrop') closeModal();
    });

    root.querySelectorAll('[data-doc-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedDocIndex = Number(btn.getAttribute('data-doc-tab')) || 0;
        renderHeatmapModal();
      });
    });
  }

  // ─── Revoke / Delete Room ──────────────────────────────────────
  async function handleRevokeRoom(slug, context) {
    if (!slug) return;
    const confirmed = window.confirm(`Revoke and delete Data Room "/room/${slug}"? Recipients will immediately lose access.`);
    if (!confirmed) return;

    try {
      await apiFetch(`/api/vdr/rooms/${encodeURIComponent(slug)}`, { method: 'DELETE' }, context);
      showToast(`Data Room "${slug}" revoked.`, 'success');
      if (context === 'admin') {
        await refreshAdminOverview();
      } else {
        await loadDashboardRooms();
      }
    } catch (err) {
      showToast(err.message || 'Failed to revoke Data Room.', 'error');
    }
  }

  // ─── Mount 1: User Dashboard (#vdr-dashboard-root) ─────────────
  async function loadDashboardRooms() {
    if (!state.dashboardRoot) return;
    state.dashboardLoading = true;
    state.dashboardError = null;
    renderDashboard();

    try {
      const data = await apiFetch('/api/vdr/rooms', { method: 'GET' }, 'user');
      const rawList = data.rooms || data.data || (Array.isArray(data) ? data : []);
      state.dashboardRooms = rawList.map(normalizeRoom).filter(Boolean);
    } catch (err) {
      state.dashboardError = err.message || 'Unable to load Data Rooms.';
    } finally {
      state.dashboardLoading = false;
      renderDashboard();
    }
  }

  function renderDashboard() {
    const root = state.dashboardRoot;
    if (!root) return;

    root.classList.add('vdr-scope');

    let bodyHtml = '';
    if (state.dashboardLoading) {
      bodyHtml = `<div class="vdr-empty"><p>Loading your Virtual Data Rooms...</p></div>`;
    } else if (state.dashboardError) {
      bodyHtml = `
        <div class="vdr-alert-error" style="display:flex; justify-content:space-between; align-items:center; gap:12px;">
          <span>${escapeHtml(state.dashboardError)}</span>
          <button type="button" class="vdr-btn vdr-btn-sm" id="vdr-dash-retry-btn">Retry</button>
        </div>
      `;
    } else if (state.dashboardRooms.length === 0) {
      bodyHtml = `
        <div class="vdr-empty">
          <div style="font-size:2rem;">🗂️</div>
          <h4>No Virtual Data Rooms Yet</h4>
          <p>Bundle multiple PDFs behind an optional NDA clickwrap &amp; passcode, and track every reader's page-by-page dwell heatmap.</p>
          <button type="button" class="vdr-btn vdr-btn-primary" id="vdr-dash-empty-create">+ Create Data Room</button>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="vdr-cards-grid">
          ${state.dashboardRooms.map((room) => {
            const expToneClass = room.expiryInfo.tone === 'danger' ? 'vdr-badge-danger' :
              room.expiryInfo.tone === 'warn' ? 'vdr-badge-warn' : 'vdr-badge-success';
            return `
              <div class="vdr-room-card">
                <div class="vdr-room-card-top">
                  <div style="min-width:0;">
                    <h4 class="vdr-room-title">${escapeHtml(room.title)}</h4>
                    ${room.description ? `<p class="vdr-room-desc">${escapeHtml(room.description)}</p>` : ''}
                  </div>
                  <span class="vdr-badge ${expToneClass}">${escapeHtml(room.expiryInfo.label)}</span>
                </div>

                <div class="vdr-badges-row">
                  <span class="vdr-badge vdr-badge-accent">📄 ${room.docCount} PDF${room.docCount === 1 ? '' : 's'}</span>
                  <span class="vdr-badge ${room.requireNda ? 'vdr-badge-warn' : ''}">${room.requireNda ? '✍️ NDA Gate' : 'No NDA'}</span>
                  <span class="vdr-badge ${room.hasPasscode ? 'vdr-badge-accent' : ''}">${room.hasPasscode ? '🔐 Passcode' : '🔓 Open Link'}</span>
                </div>

                <div class="vdr-metrics-row">
                  <div class="vdr-metric-cell">
                    <span class="vdr-metric-label">Views</span>
                    <span class="vdr-metric-val">${room.views}</span>
                  </div>
                  <div class="vdr-metric-cell">
                    <span class="vdr-metric-label">Unique</span>
                    <span class="vdr-metric-val">${room.uniqueViewers}</span>
                  </div>
                  <div class="vdr-metric-cell">
                    <span class="vdr-metric-label">Avg Read</span>
                    <span class="vdr-metric-val">${escapeHtml(formatDuration(room.avgReadSec))}</span>
                  </div>
                </div>

                <div class="vdr-room-actions">
                  <button type="button" class="vdr-btn vdr-btn-sm vdr-action-copy" data-slug="${escapeHtml(room.slug)}">
                    Copy /room/${escapeHtml(room.slug)} Link
                  </button>
                  <button type="button" class="vdr-btn vdr-btn-sm vdr-btn-primary vdr-action-heatmap" data-slug="${escapeHtml(room.slug)}">
                    View Page Heatmaps
                  </button>
                  <button type="button" class="vdr-btn vdr-btn-sm vdr-btn-danger vdr-action-revoke" data-slug="${escapeHtml(room.slug)}">
                    Revoke / Delete
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    root.innerHTML = `
      <section class="vdr-panel" aria-label="Virtual Data Rooms">
        <div class="vdr-header">
          <div class="vdr-title-wrap">
            <h3>Virtual Data Rooms &amp; Page Heatmaps</h3>
            <p class="vdr-subtitle">Share multi-PDF investor &amp; deal rooms with NDA audit trails and per-page dwell analytics.</p>
          </div>
          <div class="vdr-toolbar-actions">
            <button type="button" class="vdr-btn" id="vdr-dash-refresh-btn">Refresh</button>
            <button type="button" class="vdr-btn vdr-btn-primary" id="vdr-dash-create-btn">+ Create Data Room</button>
          </div>
        </div>
        ${bodyHtml}
      </section>
    `;

    root.querySelector('#vdr-dash-create-btn')?.addEventListener('click', () => openCreateModal('user'));
    root.querySelector('#vdr-dash-empty-create')?.addEventListener('click', () => openCreateModal('user'));
    root.querySelector('#vdr-dash-refresh-btn')?.addEventListener('click', () => loadDashboardRooms());
    root.querySelector('#vdr-dash-retry-btn')?.addEventListener('click', () => loadDashboardRooms());

    root.querySelectorAll('.vdr-action-copy').forEach((btn) => {
      btn.addEventListener('click', () => copyRoomLink(btn.getAttribute('data-slug')));
    });
    root.querySelectorAll('.vdr-action-heatmap').forEach((btn) => {
      btn.addEventListener('click', () => openHeatmapModal(btn.getAttribute('data-slug'), 'user'));
    });
    root.querySelectorAll('.vdr-action-revoke').forEach((btn) => {
      btn.addEventListener('click', () => handleRevokeRoom(btn.getAttribute('data-slug'), 'user'));
    });
  }

  function initDashboard(target) {
    injectStyles();
    const el = typeof target === 'string'
      ? document.querySelector(target)
      : (target || document.getElementById('vdr-dashboard-root'));
    if (!el) return null;
    state.dashboardRoot = el;
    loadDashboardRooms();
    return el;
  }

  // ─── Mount 2: Admin Command Center (#vdr-admin-root) ───────────
  async function refreshAdminOverview() {
    if (!state.adminRoot) return;
    state.adminLoading = true;
    state.adminError = null;
    renderAdmin();

    try {
      const [overviewRes, roomsRes] = await Promise.all([
        apiFetch('/api/admin/vdr/overview', { method: 'GET' }, 'admin').catch(() => null),
        apiFetch('/api/vdr/rooms', { method: 'GET' }, 'admin').catch(() => null)
      ]);

      if (!overviewRes && !roomsRes) {
        throw new Error('Unable to fetch Admin VDR overview. Verify your admin session.');
      }

      state.adminOverview = overviewRes || {};
      const rawRooms = (overviewRes && Array.isArray(overviewRes.rooms) && overviewRes.rooms) ||
        (roomsRes && (roomsRes.rooms || roomsRes.data || (Array.isArray(roomsRes) ? roomsRes : []))) ||
        [];
      state.adminRooms = rawRooms.map(normalizeRoom).filter(Boolean);

      const rawSigs = (overviewRes && (overviewRes.recentNdaSignatures || overviewRes.ndaSignatures || overviewRes.recentSignatures)) || [];
      state.adminSignatures = Array.isArray(rawSigs) ? rawSigs : [];
    } catch (err) {
      state.adminError = err.message || 'Failed to load Admin VDR Overview.';
    } finally {
      state.adminLoading = false;
      renderAdmin();
    }
  }

  function renderAdmin() {
    const root = state.adminRoot;
    if (!root) return;

    root.classList.add('vdr-scope', 'vdr-dark');

    const overview = state.adminOverview || {};
    const stats = overview.summary || overview.stats || overview.kpis || overview;
    const rooms = state.adminRooms;

    const totalRooms = stats.totalRooms !== undefined ? stats.totalRooms : rooms.length;
    const activeRooms = stats.activeRooms !== undefined ? stats.activeRooms :
      rooms.filter(r => r.expiryInfo.active).length;
    const totalViews = stats.totalViews !== undefined ? stats.totalViews :
      rooms.reduce((sum, r) => sum + (r.views || 0), 0);
    const totalNda = stats.totalNdaSignatures !== undefined ? stats.totalNdaSignatures :
      stats.ndaSignatures !== undefined ? stats.ndaSignatures :
      rooms.reduce((sum, r) => sum + (r.ndaCount || 0), 0);
    const avgDwell = stats.avgDwellSeconds !== undefined ? stats.avgDwellSeconds :
      stats.avgReadTimeSeconds !== undefined ? stats.avgReadTimeSeconds :
      (rooms.length ? Math.round(rooms.reduce((s, r) => s + (r.avgReadSec || 0), 0) / rooms.length) : 0);

    const q = state.adminSearch.trim().toLowerCase();
    const filteredRooms = q
      ? rooms.filter(r =>
          r.title.toLowerCase().includes(q) ||
          r.slug.toLowerCase().includes(q) ||
          r.ownerEmail.toLowerCase().includes(q)
        )
      : rooms;

    const roomsTableBody = state.adminLoading
      ? `<tr><td colspan="7" style="text-align:center; padding:28px; color:var(--vdr-text-muted);">Loading portal Data Rooms...</td></tr>`
      : state.adminError
        ? `<tr><td colspan="7" style="padding:16px;"><div class="vdr-alert-error">${escapeHtml(state.adminError)}</div></td></tr>`
        : filteredRooms.length === 0
          ? `<tr><td colspan="7" style="text-align:center; padding:28px; color:var(--vdr-text-muted);">No Data Rooms match your view.</td></tr>`
          : filteredRooms.map((room) => {
              const expToneClass = room.expiryInfo.tone === 'danger' ? 'vdr-badge-danger' :
                room.expiryInfo.tone === 'warn' ? 'vdr-badge-warn' : 'vdr-badge-success';
              return `
                <tr>
                  <td>
                    <div style="font-weight:700;">${escapeHtml(room.title)}</div>
                    <div style="font-size:0.75rem; color:var(--vdr-text-muted);">
                      <code>/room/${escapeHtml(room.slug)}</code>
                      ${room.ownerEmail ? ` · ${escapeHtml(room.ownerEmail)}` : ''}
                    </div>
                  </td>
                  <td>
                    <span class="vdr-badge vdr-badge-accent">${room.docCount} PDF${room.docCount === 1 ? '' : 's'}</span>
                  </td>
                  <td>
                    <div class="vdr-badges-row">
                      ${room.requireNda ? '<span class="vdr-badge vdr-badge-warn">NDA</span>' : '<span class="vdr-badge">Open</span>'}
                      ${room.hasPasscode ? '<span class="vdr-badge vdr-badge-accent">Passcode</span>' : ''}
                      ${room.watermarkDownloads ? '<span class="vdr-badge">Watermark</span>' : ''}
                    </div>
                  </td>
                  <td>
                    <strong>${room.views}</strong>
                    <div style="font-size:0.74rem; color:var(--vdr-text-muted);">${room.uniqueViewers} unique</div>
                  </td>
                  <td><strong>${escapeHtml(formatDuration(room.avgReadSec))}</strong></td>
                  <td><span class="vdr-badge ${expToneClass}">${escapeHtml(room.expiryInfo.label)}</span></td>
                  <td style="text-align:right; white-space:nowrap;">
                    <div style="display:inline-flex; gap:6px;">
                      <button type="button" class="vdr-btn vdr-btn-sm vdr-btn-primary vdr-admin-heatmap" data-slug="${escapeHtml(room.slug)}">
                        Inspect Page Heatmaps
                      </button>
                      <button type="button" class="vdr-btn vdr-btn-sm vdr-admin-copy" data-slug="${escapeHtml(room.slug)}">
                        Copy Link
                      </button>
                      <button type="button" class="vdr-btn vdr-btn-sm vdr-btn-danger vdr-admin-revoke" data-slug="${escapeHtml(room.slug)}">
                        Revoke / Delete
                      </button>
                    </div>
                  </td>
                </tr>
              `;
            }).join('');

    const ndaFeedHtml = state.adminSignatures.length === 0
      ? `<tr><td colspan="5" style="text-align:center; padding:20px; color:var(--vdr-text-muted);">No recent NDA signatures recorded across portal rooms.</td></tr>`
      : state.adminSignatures.map((sig) => {
          const signerName = sig.visitorName || sig.name || sig.signerName || '—';
          const signerEmail = sig.visitorEmail || sig.email || sig.signerEmail || '—';
          const roomLabel = sig.roomTitle || (sig.roomSlug ? `/room/${sig.roomSlug}` : sig.slug ? `/room/${sig.slug}` : '—');
          const geoStr = formatGeo(sig.geo, sig);
          const ipGeo = [sig.ip || sig.ipAddress, geoStr !== 'Unknown Location' ? geoStr : ''].filter(Boolean).join(' · ') || '—';
          const acceptedAt = formatDateTime(sig.acceptedAt || sig.signedAt || sig.timestamp);
          return `
            <tr>
              <td><strong>${escapeHtml(signerName)}</strong></td>
              <td>${escapeHtml(signerEmail)}</td>
              <td><code>${escapeHtml(roomLabel)}</code></td>
              <td>${escapeHtml(ipGeo)}</td>
              <td>${escapeHtml(acceptedAt)}</td>
            </tr>
          `;
        }).join('');

    root.innerHTML = `
      <div class="vdr-panel" style="margin-top:0;">
        <div class="vdr-kpi-grid">
          <div class="vdr-kpi-card">
            <div class="vdr-kpi-label">Total Data Rooms</div>
            <div class="vdr-kpi-value">${totalRooms}</div>
            <div class="vdr-kpi-sub">All user &amp; admin rooms</div>
          </div>
          <div class="vdr-kpi-card">
            <div class="vdr-kpi-label">Active Rooms</div>
            <div class="vdr-kpi-value" style="color:var(--vdr-success);">${activeRooms}</div>
            <div class="vdr-kpi-sub">Unexpired &amp; unrevoked</div>
          </div>
          <div class="vdr-kpi-card">
            <div class="vdr-kpi-label">Total Room Views</div>
            <div class="vdr-kpi-value" style="color:var(--vdr-accent);">${totalViews}</div>
            <div class="vdr-kpi-sub">Tracked reader sessions</div>
          </div>
          <div class="vdr-kpi-card">
            <div class="vdr-kpi-label">NDA Signatures / Avg Dwell</div>
            <div class="vdr-kpi-value">${totalNda} <span style="font-size:1rem; font-weight:700; color:var(--vdr-text-muted);">/ ${escapeHtml(formatDuration(avgDwell))}</span></div>
            <div class="vdr-kpi-sub">Clickwrap audit &amp; dwell</div>
          </div>
        </div>

        <div class="vdr-admin-toolbar">
          <div class="vdr-toolbar-actions">
            <button type="button" class="vdr-btn vdr-btn-primary" id="vdr-admin-create-btn">+ Create Admin Data Room</button>
            <button type="button" class="vdr-btn" id="vdr-admin-refresh-btn">Refresh VDRs</button>
          </div>
          <input type="search" class="vdr-search-input" id="vdr-admin-search" placeholder="Filter by title, slug, or owner..." value="${escapeHtml(state.adminSearch)}">
        </div>

        <div class="vdr-table-wrap">
          <table class="vdr-table">
            <thead>
              <tr>
                <th>Data Room</th>
                <th>Docs</th>
                <th>Security</th>
                <th>Views</th>
                <th>Avg Read</th>
                <th>Status</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody>${roomsTableBody}</tbody>
          </table>
        </div>

        <div class="vdr-feed-section">
          <h4 class="vdr-feed-title">Recent NDA Signatures Feed</h4>
          <div class="vdr-table-wrap">
            <table class="vdr-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Data Room</th>
                  <th>IP &amp; Geo</th>
                  <th>Accepted At</th>
                </tr>
              </thead>
              <tbody>${ndaFeedHtml}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    root.querySelector('#vdr-admin-create-btn')?.addEventListener('click', () => openCreateModal('admin'));
    root.querySelector('#vdr-admin-refresh-btn')?.addEventListener('click', () => refreshAdminOverview());

    const searchInput = root.querySelector('#vdr-admin-search');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.adminSearch = e.target.value;
        const pos = e.target.selectionStart;
        renderAdmin();
        const nextInput = root.querySelector('#vdr-admin-search');
        if (nextInput) {
          nextInput.focus();
          if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
        }
      });
    }

    root.querySelectorAll('.vdr-admin-heatmap').forEach((btn) => {
      btn.addEventListener('click', () => openHeatmapModal(btn.getAttribute('data-slug'), 'admin'));
    });
    root.querySelectorAll('.vdr-admin-copy').forEach((btn) => {
      btn.addEventListener('click', () => copyRoomLink(btn.getAttribute('data-slug')));
    });
    root.querySelectorAll('.vdr-admin-revoke').forEach((btn) => {
      btn.addEventListener('click', () => handleRevokeRoom(btn.getAttribute('data-slug'), 'admin'));
    });
  }

  function initAdmin(target) {
    injectStyles();
    const el = typeof target === 'string'
      ? document.querySelector(target)
      : (target || document.getElementById('vdr-admin-root'));
    if (!el) return null;
    state.adminRoot = el;
    refreshAdminOverview();
    return el;
  }

  // ─── Export & Auto-Init ────────────────────────────────────────
  window.VaultVdrStudio = {
    initDashboard,
    initAdmin,
    refreshAdminOverview
  };

  function autoBoot() {
    if (document.getElementById('vdr-dashboard-root')) {
      initDashboard('#vdr-dashboard-root');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoBoot);
  } else {
    autoBoot();
  }
})();
