/* ═══════════════════════════════════════════════════════════════
   VAULT — Admin Panel Logic (with Authentication)
   ═══════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  // ─── Auth State (Ephemeral sessionStorage + HttpOnly Bound Cookie) ─
  try { localStorage.removeItem('vault_admin_token'); } catch (_) {}
  let adminToken = sessionStorage.getItem('vault_admin_token') || null;
  let pendingChallengeId = null;
  let pendingMfaType = null;

  function clearAdminAuth() {
    adminToken = null;
    try { sessionStorage.removeItem('vault_admin_token'); } catch (_) {}
    try { localStorage.removeItem('vault_admin_token'); } catch (_) {}
  }

  function getAuthHeaders() {
    return adminToken ? { 'X-Admin-Token': adminToken } : {};
  }

  async function authFetch(url, options = {}) {
    options.headers = { ...options.headers, ...getAuthHeaders() };
    const res = await fetch(url, options);
    if (res.status === 401 && url !== '/api/admin/check') {
      clearAdminAuth();
      showLogin('Session expired or revoked. Please verify your credentials again.');
    }
    return res;
  }

  // ─── Toast notifications ─────────────────────────────────────
  function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('out');
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  // ─── Format helpers ──────────────────────────────────────────
  function formatSize(bytes) {
    if (bytes === 0) return '0 B';
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + sizes[i];
  }

  function formatDate(iso) {
    const d = new Date(iso);
    return d.toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  }

  function formatExactDate(iso) {
    if (!iso) return 'N/A';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric'
    });
  }

  function formatExactTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-US', {
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
    });
  }

  function formatRelative(iso) {
    const date = new Date(iso);
    const now = new Date();
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;
    return formatDate(iso);
  }

  function parseBrowser(ua) {
    if (!ua) return 'Unknown';
    if (ua.includes('Chrome') && !ua.includes('Edg')) return 'Chrome';
    if (ua.includes('Firefox')) return 'Firefox';
    if (ua.includes('Safari') && !ua.includes('Chrome')) return 'Safari';
    if (ua.includes('Edg')) return 'Edge';
    if (ua.includes('Opera') || ua.includes('OPR')) return 'Opera';
    return 'Other';
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  // ─── Login / Logout ──────────────────────────────────────────
  function resetMfaStep() {
    pendingChallengeId = null;
    pendingMfaType = null;
    const credGroup = document.getElementById('login-credentials-group');
    const totpField = document.getElementById('login-totp-field');
    const totpInput = document.getElementById('login-totp');
    const mfaNotice = document.getElementById('login-mfa-notice');
    const resendBtn = document.getElementById('btn-resend-admin-otp');
    const loginBtn = document.getElementById('login-btn');

    if (credGroup) credGroup.style.display = 'block';
    if (totpField) totpField.style.display = 'none';
    if (mfaNotice) mfaNotice.style.display = 'none';
    if (resendBtn) resendBtn.style.display = 'none';
    if (totpInput) {
      totpInput.value = '';
      totpInput.required = false;
    }
    if (loginBtn) {
      loginBtn.disabled = false;
      loginBtn.querySelector('span').textContent = 'Sign In';
    }
  }

  function showLogin(reasonMessage = '') {
    document.getElementById('login-overlay').style.display = 'flex';
    document.getElementById('admin-dashboard').style.display = 'none';
    resetMfaStep();
    const errorEl = document.getElementById('login-error');
    const errorText = document.getElementById('login-error-text');
    if (reasonMessage && errorEl && errorText) {
      errorText.textContent = reasonMessage;
      errorEl.style.display = 'flex';
    } else if (errorEl) {
      errorEl.style.display = 'none';
    }
  }

  function showDashboard() {
    document.getElementById('login-overlay').style.display = 'none';
    document.getElementById('admin-dashboard').style.display = 'block';
    loadStats();
    loadFiles();
    loadInquiries();
    loadReports();
  }

  async function checkAuth() {
    if (!adminToken) {
      showLogin();
      return;
    }
    try {
      const res = await authFetch('/api/admin/check');
      const data = await res.json();
      if (data.authenticated) {
        showDashboard();
      } else {
        clearAdminAuth();
        showLogin();
      }
    } catch {
      showLogin();
    }
  }

  function initLogin() {
    const form = document.getElementById('login-form');
    const errorEl = document.getElementById('login-error');
    const errorText = document.getElementById('login-error-text');
    const loginBtn = document.getElementById('login-btn');
    const credGroup = document.getElementById('login-credentials-group');
    const totpField = document.getElementById('login-totp-field');
    const totpInput = document.getElementById('login-totp');
    const totpLabel = document.getElementById('login-totp-label');
    const mfaNotice = document.getElementById('login-mfa-notice');
    const mfaNoticeText = document.getElementById('login-mfa-notice-text');
    const resendBtn = document.getElementById('btn-resend-admin-otp');
    const backBtn = document.getElementById('btn-mfa-back');

    if (backBtn) {
      backBtn.addEventListener('click', () => {
        resetMfaStep();
        if (errorEl) errorEl.style.display = 'none';
      });
    }

    if (resendBtn) {
      resendBtn.addEventListener('click', async () => {
        if (!pendingChallengeId) return;
        resendBtn.disabled = true;
        resendBtn.textContent = 'Sending...';
        try {
          const res = await fetch('/api/admin/login/resend-otp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ challengeId: pendingChallengeId })
          });
          const data = await res.json();
          if (res.ok && data.success) {
            if (mfaNoticeText) mfaNoticeText.textContent = data.message || 'Fresh code sent to your Telegram.';
            if (errorEl) errorEl.style.display = 'none';
          } else if (errorEl && errorText) {
            errorText.textContent = data.error || 'Could not resend code.';
            errorEl.style.display = 'flex';
          }
        } catch {
          if (errorEl && errorText) {
            errorText.textContent = 'Network error resending code.';
            errorEl.style.display = 'flex';
          }
        } finally {
          resendBtn.disabled = false;
          resendBtn.textContent = 'Resend Telegram Code';
        }
      });
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorEl.style.display = 'none';
      loginBtn.disabled = true;
      loginBtn.querySelector('span').textContent = pendingMfaType ? 'Verifying Code...' : 'Verifying Credentials...';

      const username = document.getElementById('login-username').value.trim();
      const password = document.getElementById('login-password').value;
      const totpToken = totpInput ? totpInput.value.trim() : '';

      const payload = { username, password };
      if (totpToken) payload.totpToken = totpToken;
      if (pendingChallengeId) payload.challengeId = pendingChallengeId;

      try {
        const res = await fetch('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const data = await res.json();

        // Step 2 MFA Challenge required (Telegram OTP or Authenticator TOTP)
        if (data.requires2FA) {
          pendingChallengeId = data.challengeId || null;
          pendingMfaType = data.mfaType || 'totp';

          if (credGroup) credGroup.style.display = 'none';
          if (mfaNotice && mfaNoticeText) {
            mfaNoticeText.textContent = data.message || 'Enter your 6-digit verification code.';
            mfaNotice.style.display = 'flex';
          }
          if (totpLabel) {
            totpLabel.textContent = pendingMfaType === 'telegram'
              ? 'Telegram 6-Digit Security Code'
              : 'Authenticator 6-Digit Code';
          }
          if (resendBtn) {
            resendBtn.style.display = pendingMfaType === 'telegram' ? 'inline-block' : 'none';
          }
          if (totpField) {
            totpField.style.display = 'block';
            if (totpInput) {
              totpInput.value = '';
              totpInput.required = true;
              totpInput.focus();
            }
          }
          loginBtn.disabled = false;
          loginBtn.querySelector('span').textContent = 'Verify Code & Sign In';
          return;
        }

        if (res.ok && data.success) {
          adminToken = data.token;
          sessionStorage.setItem('vault_admin_token', adminToken);
          try { localStorage.removeItem('vault_admin_token'); } catch (_) {}
          resetMfaStep();
          showDashboard();
          showToast(`Signed in securely (${data.mfaMethod || 'MFA Verified'})`, 'success');
        } else {
          errorText.textContent = data.error || 'Invalid credentials';
          errorEl.style.display = 'flex';
          if (totpInput && totpField && totpField.style.display !== 'none') {
            totpInput.value = '';
            totpInput.focus();
          }
          form.style.animation = 'none';
          form.offsetHeight; // Trigger reflow
          form.style.animation = 'shake 0.4s ease';
        }
      } catch {
        errorText.textContent = 'Connection error. Try again.';
        errorEl.style.display = 'flex';
      }

      loginBtn.disabled = false;
      loginBtn.querySelector('span').textContent = (totpField && totpField.style.display !== 'none') ? 'Verify Code & Sign In' : 'Sign In';
    });
  }

  function initLogout() {
    const logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        try {
          await authFetch('/api/admin/logout', { method: 'POST' });
        } catch { /* ignore */ }
        clearAdminAuth();
        showLogin();
        showToast('Logged out securely', 'success');
      });
    }

    const cloakBtn = document.getElementById('cloak-btn');
    if (cloakBtn) {
      cloakBtn.addEventListener('click', async () => {
        if (!confirm('Activate Emergency 404 Cloak? /admin will return 404 until you run /uncloak in Telegram or visit your secret key URL.')) {
          return;
        }
        try {
          await authFetch('/api/admin/cloak', { method: 'POST' });
        } catch { /* ignore */ }
        clearAdminAuth();
        window.location.href = '/';
      });
    }
  }

  // ─── Tabs ────────────────────────────────────────────────────
  function initTabs() {
    const tabs = document.querySelectorAll('.admin-tab');
    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        tabs.forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.admin-panel').forEach(p => p.classList.remove('active'));

        tab.classList.add('active');
        const panelId = 'panel-' + tab.getAttribute('data-tab');
        const panel = document.getElementById(panelId);
        if (panel) panel.classList.add('active');

        loadStats();
        if (tab.getAttribute('data-tab') === 'files') loadFiles();
        if (tab.getAttribute('data-tab') === 'inquiries') loadInquiries();
        if (tab.getAttribute('data-tab') === 'reports') loadReports();
        if (tab.getAttribute('data-tab') === 'visitors') {
          loadVisitors();
          setTimeout(() => {
            if (overviewRadarMap) overviewRadarMap.invalidateSize();
          }, 150);
        }
        if (tab.getAttribute('data-tab') === 'analytics') loadAnalytics();
        if (tab.getAttribute('data-tab') === 'vdr' && window.VaultVdrStudio) {
          window.VaultVdrStudio.initAdmin();
        }
        if (tab.getAttribute('data-tab') === 'alerts') {
          loadAlertConfig();
          check2FAStatus();
        }
        if (tab.getAttribute('data-tab') === 'email') loadEmailConfig();
        if (tab.getAttribute('data-tab') === 'secret') checkSoundStatus();
      });
    });

    const refreshAnalyticsBtn = document.getElementById('btn-refresh-analytics');
    if (refreshAnalyticsBtn) {
      refreshAnalyticsBtn.addEventListener('click', loadAnalytics);
    }

    const refreshInquiriesBtn = document.getElementById('refresh-inquiries');
    if (refreshInquiriesBtn) {
      refreshInquiriesBtn.addEventListener('click', loadInquiries);
    }

    const refreshReportsBtn = document.getElementById('refresh-reports-btn');
    if (refreshReportsBtn) {
      refreshReportsBtn.addEventListener('click', loadReports);
    }

    const refreshEmailBtn = document.getElementById('refresh-email-btn');
    if (refreshEmailBtn) {
      refreshEmailBtn.addEventListener('click', loadEmailConfig);
    }
  }

  // ─── File Upload ─────────────────────────────────────────────
  function initUpload() {
    const zone = document.getElementById('upload-zone');
    const fileInput = document.getElementById('file-input');
    const browseBtn = document.getElementById('browse-btn');

    browseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInput.click();
    });

    zone.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', (e) => {
      const files = Array.from(e.target.files);
      files.forEach(file => uploadFile(file));
      fileInput.value = '';
    });

    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('drag-over');
    });

    zone.addEventListener('dragleave', () => {
      zone.classList.remove('drag-over');
    });

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('drag-over');
      const files = Array.from(e.dataTransfer.files).filter(f => f.type === 'application/pdf');
      if (files.length === 0) {
        showToast('Only PDF files are accepted', 'error');
        return;
      }
      files.forEach(file => uploadFile(file));
    });
  }

  async function uploadFile(file) {
    const progressEl = document.getElementById('upload-progress');
    const filenameEl = document.getElementById('progress-filename');
    const percentEl = document.getElementById('progress-percent');
    const fillEl = document.getElementById('progress-bar-fill');

    progressEl.classList.add('active');
    filenameEl.textContent = file.name;
    percentEl.textContent = '0%';
    fillEl.style.width = '0%';

    const formData = new FormData();
    formData.append('pdf', file);

    try {
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();

        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            percentEl.textContent = pct + '%';
            fillEl.style.width = pct + '%';
          }
        });

        xhr.addEventListener('load', () => {
          if (xhr.status === 200) {
            resolve(JSON.parse(xhr.responseText));
          } else if (xhr.status === 401) {
            clearAdminAuth();
            showLogin('Session expired or revoked. Please sign in again.');
            reject(new Error('Session expired'));
          } else {
            reject(new Error('Upload failed'));
          }
        });

        xhr.addEventListener('error', () => reject(new Error('Upload failed')));
        xhr.open('POST', '/api/upload');
        xhr.setRequestHeader('X-Admin-Token', adminToken);
        xhr.send(formData);
      });

      showToast(`"${file.name}" uploaded successfully!`, 'success');
      loadFiles();

      setTimeout(() => {
        progressEl.classList.remove('active');
        fillEl.style.width = '0%';
      }, 1500);

    } catch (err) {
      showToast('Upload failed: ' + err.message, 'error');
      progressEl.classList.remove('active');
    }
  }

  // ─── Load Analytics Stats ───────────────────────────────────
  async function loadStats() {
    try {
      const res = await authFetch('/api/stats');
      if (!res.ok) return;
      const data = await res.json();

      const filesVal = document.getElementById('stat-files-val');
      const downloadsVal = document.getElementById('stat-downloads-val');
      const sizeVal = document.getElementById('stat-size-val');
      const visitorsVal = document.getElementById('stat-visitors-val');
      const contactsVal = document.getElementById('stat-contacts-val');
      const badge = document.getElementById('inquiries-badge');

      if (filesVal) filesVal.textContent = data.totalFiles || 0;
      if (downloadsVal) downloadsVal.textContent = data.totalDownloads || 0;
      if (sizeVal) sizeVal.textContent = formatSize(data.totalSize || 0);
      if (visitorsVal) visitorsVal.textContent = data.totalVisitors || 0;
      if (contactsVal) contactsVal.textContent = data.totalContacts || 0;

      if (badge) {
        if (data.unreadContacts > 0) {
          badge.style.display = 'inline-block';
          badge.textContent = data.unreadContacts;
        } else {
          badge.style.display = 'none';
        }
      }
    } catch (e) {
      // non-blocking
    }
  }

  // ─── Load & Render Files ─────────────────────────────────────
  async function loadFiles() {
    const listEl = document.getElementById('admin-files-list');
    const emptyEl = document.getElementById('files-empty');
    const countEl = document.getElementById('file-count');

    try {
      const res = await fetch('/api/pdfs');
      const files = await res.json();

      countEl.textContent = files.length + ' file' + (files.length !== 1 ? 's' : '');

      if (files.length === 0) {
        listEl.innerHTML = '';
        emptyEl.style.display = 'block';
        return;
      }

      emptyEl.style.display = 'none';
      listEl.innerHTML = files.map(file => `
        <div class="admin-file-item">
          <div class="admin-file-icon">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path d="M14 2H6C4.9 2 4 2.9 4 4V20C4 21.1 4.9 22 6 22H18C19.1 22 20 21.1 20 20V8L14 2Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
              <polyline points="14,2 14,8 20,8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
            </svg>
          </div>
          <div class="admin-file-info">
            <div class="admin-file-name">${escapeHtml(file.originalName)}</div>
            <div class="admin-file-meta">
              <span>${formatSize(file.size)}</span>
              <span>&bull;</span>
              <span>${formatRelative(file.uploadedAt)}</span>
              <span>&bull;</span>
              <span style="color:#818cf8; font-weight:600;">${file.downloads || 0} downloads</span>
            </div>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <select class="admin-category-select" onchange="updateFileCategory('${escapeHtml(file.filename)}', this.value)" style="background:var(--bg-glass-strong); border:1px solid var(--border-medium); color:var(--text-primary); border-radius:8px; padding:6px 10px; font-size:0.78rem; outline:none; cursor:pointer;" title="Assign Document Category">
              <option value="general" ${(file.category || 'general') === 'general' ? 'selected' : ''}>General</option>
              <option value="legal" ${file.category === 'legal' ? 'selected' : ''}>Legal &amp; Contracts</option>
              <option value="reports" ${file.category === 'reports' ? 'selected' : ''}>Reports &amp; Financials</option>
              <option value="academic" ${file.category === 'academic' ? 'selected' : ''}>Academic &amp; Records</option>
              <option value="invoices" ${file.category === 'invoices' ? 'selected' : ''}>Invoices &amp; Receipts</option>
            </select>
            <button class="admin-file-delete" onclick="deleteFile('${escapeHtml(file.filename)}')" title="Delete File">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <polyline points="3,6 5,6 21,6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
                <path d="M19 6V20A2 2 0 0117 22H7A2 2 0 015 20V6M8 6V4A2 2 0 0110 2H14A2 2 0 0116 4V6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
        </div>
      `).join('');

    } catch (e) {
      showToast('Failed to load files', 'error');
    }
  }

  // ─── Update File Category (global) ───────────────────────────
  window.updateFileCategory = async function (filename, category) {
    try {
      const res = await authFetch('/api/pdfs/' + encodeURIComponent(filename) + '/category', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category })
      });
      if (res.ok) {
        showToast('Category updated successfully', 'success');
      } else {
        showToast('Failed to update category', 'error');
      }
    } catch {
      showToast('Category update failed', 'error');
    }
  };

  // ─── Load & Render Inquiries ─────────────────────────────────
  async function loadInquiries() {
    const listEl = document.getElementById('inquiries-list');
    const emptyEl = document.getElementById('inquiries-empty');
    const countEl = document.getElementById('inquiry-count');
    if (!listEl) return;

    try {
      const res = await authFetch('/api/contacts');
      if (res.status === 401) {
        clearAdminAuth();
        showLogin('Session expired or revoked. Please sign in again.');
        return;
      }
      const contacts = await res.json();
      if (countEl) countEl.textContent = contacts.length;

      if (!contacts || contacts.length === 0) {
        listEl.innerHTML = '';
        if (emptyEl) emptyEl.style.display = 'block';
        return;
      }

      if (emptyEl) emptyEl.style.display = 'none';
      listEl.innerHTML = contacts.map(c => `
        <div style="background:var(--bg-card); border:1px solid ${c.read ? 'var(--border-subtle)' : 'rgba(129,140,248,0.45)'}; border-radius:14px; padding:18px 20px; position:relative;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px; gap:12px; flex-wrap:wrap;">
            <div>
              <span style="font-weight:700; color:var(--text-primary); font-size:1rem;">${escapeHtml(c.name)}</span>
              <a href="mailto:${escapeHtml(c.email)}" style="color:#818cf8; font-size:0.85rem; margin-left:8px; text-decoration:underline;">${escapeHtml(c.email)}</a>
              ${!c.read ? '<span style="background:#ec4899; color:#fff; font-size:0.68rem; font-weight:700; padding:2px 7px; border-radius:10px; margin-left:8px;">NEW</span>' : ''}
              ${c.sentViaSmtp
                ? '<span style="background:rgba(16,185,129,0.15); color:#34d399; font-size:0.68rem; font-weight:700; padding:2px 7px; border-radius:10px; margin-left:6px; border:1px solid rgba(16,185,129,0.3);">✓ Emailed</span>'
                : '<span style="background:rgba(245,158,11,0.15); color:#f59e0b; font-size:0.68rem; font-weight:700; padding:2px 7px; border-radius:10px; margin-left:6px; border:1px solid rgba(245,158,11,0.3);">⚠️ No SMTP</span>'
              }
            </div>
            <div style="font-size:0.8rem; color:var(--text-muted);">${formatDate(c.timestamp)}</div>
          </div>
          ${c.subject ? `<div style="font-weight:600; color:var(--accent-violet); font-size:0.9rem; margin-bottom:6px;">Subject: ${escapeHtml(c.subject)}</div>` : ''}
          <p style="color:var(--text-secondary); font-size:0.9rem; line-height:1.6; margin-bottom:12px; white-space:pre-wrap;">${escapeHtml(c.message)}</p>
          <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.78rem; color:var(--text-muted); border-top:1px solid var(--border-subtle); padding-top:10px;">
            <span>IP: ${escapeHtml(c.ip || 'Unknown')}</span>
            <div style="display:flex; gap:8px;">
              ${c.previewUrl ? `<a href="${c.previewUrl}" target="_blank" rel="noopener" style="background:rgba(2,132,199,0.15); border:1px solid rgba(2,132,199,0.3); color:#38bdf8; border-radius:6px; padding:4px 10px; font-size:0.78rem; text-decoration:none; display:inline-flex; align-items:center; gap:4px;"><span>View Mail</span> ↗</a>` : ''}
              <button onclick="resendAck('${c.id}')" title="Dispatch acknowledgment letter to ${escapeHtml(c.email)}" style="background:rgba(129,140,248,0.12); border:1px solid rgba(129,140,248,0.3); color:#818cf8; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:0.78rem;">📧 Send Ack</button>
              ${!c.read ? `<button onclick="markInquiryRead('${c.id}')" style="background:var(--bg-glass-strong); border:1px solid var(--border-medium); color:#34d399; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:0.78rem;">Mark Read</button>` : ''}
              <button onclick="deleteInquiry('${c.id}')" style="background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.25); color:#ef4444; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:0.78rem;">Delete</button>
            </div>
          </div>
        </div>
      `).join('');
    } catch (e) {
      showToast('Failed to load inquiries', 'error');
    }
  }

  // ─── Mark Inquiry as Read ────────────────────────────────────
  window.markInquiryRead = async function (id) {
    try {
      const res = await authFetch('/api/contacts/' + id + '/read', { method: 'PUT' });
      if (res.ok) {
        showToast('Marked inquiry as read', 'success');
        loadInquiries();
        loadStats();
      }
    } catch {
      showToast('Failed to update inquiry', 'error');
    }
  };

  // ─── Delete Inquiry ──────────────────────────────────────────
  window.deleteInquiry = async function (id) {
    if (!confirm('Are you sure you want to delete this message?')) return;
    try {
      const res = await authFetch('/api/contacts/' + id, { method: 'DELETE' });
      if (res.ok) {
        showToast('Message deleted', 'success');
        loadInquiries();
        loadStats();
      }
    } catch {
      showToast('Failed to delete message', 'error');
    }
  };

  // ─── Resend Acknowledgment Email ─────────────────────────────
  window.resendAck = async function (id) {
    try {
      showToast('Dispatching acknowledgment email...', 'info');
      const res = await authFetch(`/api/admin/contacts/${id}/resend-ack`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(data.message || 'Acknowledgment successfully emailed!', 'success');
        loadInquiries();
      } else {
        showToast(data.error || 'Failed to dispatch email', 'error');
      }
    } catch (e) {
      showToast('Error dispatching acknowledgment: ' + e.message, 'error');
    }
  };

  // ─── Delete File (global) ────────────────────────────────────
  window.deleteFile = async function (filename) {
    if (!confirm('Are you sure you want to delete this file?')) return;

    try {
      const res = await authFetch('/api/pdfs/' + encodeURIComponent(filename), { method: 'DELETE' });
      if (res.status === 401) {
        clearAdminAuth();
        showLogin('Session expired or revoked. Please sign in again.');
        return;
      }
      if (res.ok) {
        showToast('File deleted', 'success');
        loadFiles();
        loadStats();
      } else {
        showToast('Delete failed', 'error');
      }
    } catch (e) {
      showToast('Delete failed', 'error');
    }
  };

  // ─── Permanent Visitor Logs & Geolocation Security Radar ───
  let allVisitors = [];
  let geoStats = null;
  let currentVisitorSort = 'desc';
  let currentVisitorSearch = '';
  let currentVisitorFilter = 'all';
  let activeTelemetryRecord = null;
  let leafletGpsMap = null;
  let leafletGpsMarker = null;
  let leafletGpsCircle = null;
  let overviewRadarMap = null;
  let overviewRadarLayer = null;
  let visitorAutoRefreshTimer = null;

  // High-accuracy GPS classification based on device-reported radius (in metres)
  function getGpsAccuracyClassification(accuracy) {
    const acc = Number(accuracy);
    if (isNaN(acc) || acc < 0) {
      return {
        category: 'Unknown reported accuracy',
        color: '#94a3b8',
        bg: 'rgba(148,163,184,0.15)',
        border: 'rgba(148,163,184,0.3)',
        dot: '⚪'
      };
    }
    if (acc < 10) {
      return {
        category: 'High reported accuracy',
        color: '#10b981',
        bg: 'rgba(16,185,129,0.15)',
        border: 'rgba(16,185,129,0.3)',
        dot: '🟢'
      };
    }
    if (acc <= 50) {
      return {
        category: 'Moderate reported accuracy',
        color: '#eab308',
        bg: 'rgba(234,179,8,0.15)',
        border: 'rgba(234,179,8,0.3)',
        dot: '🟡'
      };
    }
    if (acc <= 100) {
      return {
        category: 'Low reported accuracy',
        color: '#f97316',
        bg: 'rgba(249,115,22,0.15)',
        border: 'rgba(249,115,22,0.3)',
        dot: '🟠'
      };
    }
    return {
      category: 'Poor reported accuracy',
      color: '#ef4444',
      bg: 'rgba(239,68,68,0.15)',
      border: 'rgba(239,68,68,0.3)',
      dot: '🔴'
    };
  }

  function renderVisitorsTable() {
    const tbody = document.getElementById('visitors-tbody');
    const emptyEl = document.getElementById('visitors-empty');
    const countEl = document.getElementById('visitor-count');
    const tableWrapper = document.querySelector('.visitors-table-wrapper');
    if (!tbody) return;

    let filtered = allVisitors.slice();

    // 0. Quick Filter Chip
    if (currentVisitorFilter === 'gps') {
      filtered = filtered.filter(v => v.highAccuracyGps && v.highAccuracyGps.status === 'granted');
    } else if (currentVisitorFilter === 'datacenter') {
      filtered = filtered.filter(v => Boolean(v.isDatacenter || v.isProxy || v.isHosting));
    } else if (currentVisitorFilter === 'mobile') {
      filtered = filtered.filter(v => v.deviceType === 'Mobile' || v.deviceType === 'Tablet');
    } else if (currentVisitorFilter === 'bot') {
      filtered = filtered.filter(v => Boolean(v.webdriver));
    } else if (currentVisitorFilter === 'actions') {
      filtered = filtered.filter(v => ['click', 'download', 'share_view', 'gps_location_lock'].includes(v.actionType) || Boolean(v.clickTarget));
    }

    // 1. Search Filter (multi-attribute, high-fidelity)
    if (currentVisitorSearch) {
      const q = currentVisitorSearch.toLowerCase();
      filtered = filtered.filter(v => {
        const ip = (v.ip || '').toLowerCase();
        const page = (v.page || '').toLowerCase();
        const country = (v.country || '').toLowerCase();
        const city = (v.city || '').toLowerCase();
        const district = (v.district || '').toLowerCase();
        const zip = (v.zip || '').toLowerCase();
        const region = (v.region || '').toLowerCase();
        const isp = (v.isp || v.org || '').toLowerCase();
        const asn = (v.asNumber || '').toLowerCase();
        const browser = (v.browserName || parseBrowser(v.userAgent)).toLowerCase();
        const os = (v.osName || v.platform || '').toLowerCase();
        const model = (v.deviceModel || '').toLowerCase();
        const utm = (v.utmSource || v.utmCampaign || '').toLowerCase();
        const addr = (v.resolvedAddress || v.highAccuracyGps?.resolvedAddress || '').toLowerCase();
        const device = (v.deviceType || '').toLowerCase();
        const action = (v.actionType || '').toLowerCase();
        const click = (v.clickTarget || '').toLowerCase();
        const net = (v.network || '').toLowerCase();
        const sDate = (v.serverDate || formatExactDate(v.timestamp)).toLowerCase();
        const sTime = (v.serverTime || formatExactTime(v.timestamp)).toLowerCase();
        const cDate = (v.clientLocalDate || '').toLowerCase();
        const cTime = (v.clientLocalTime || '').toLowerCase();
        const tz = (v.timezone || '').toLowerCase();
        const dateStr = formatDate(v.timestamp).toLowerCase();
        const gpsLat = v.highAccuracyGps?.latitude ? String(v.highAccuracyGps.latitude) : '';
        const gpsLon = v.highAccuracyGps?.longitude ? String(v.highAccuracyGps.longitude) : '';
        const gpsAcc = v.highAccuracyGps?.accuracy ? String(v.highAccuracyGps.accuracy) : '';
        const gpsClassStr = (v.highAccuracyGps?.accuracyClass || '').toLowerCase();
        const gpsStatus = (v.highAccuracyGps?.status || '').toLowerCase();
        return ip.includes(q) || page.includes(q) || country.includes(q) ||
               city.includes(q) || district.includes(q) || zip.includes(q) || region.includes(q) ||
               isp.includes(q) || asn.includes(q) || browser.includes(q) || os.includes(q) ||
               model.includes(q) || utm.includes(q) || addr.includes(q) ||
               device.includes(q) || action.includes(q) ||
               click.includes(q) || net.includes(q) || sDate.includes(q) ||
               sTime.includes(q) || cDate.includes(q) || cTime.includes(q) ||
               tz.includes(q) || dateStr.includes(q) ||
               gpsLat.includes(q) || gpsLon.includes(q) || gpsAcc.includes(q) ||
               gpsClassStr.includes(q) || gpsStatus.includes(q);
      });
    }

    // 2. Date Sort (Newest vs Oldest)
    filtered.sort((a, b) => {
      const timeA = new Date(a.timestamp || 0).getTime();
      const timeB = new Date(b.timestamp || 0).getTime();
      return currentVisitorSort === 'asc' ? timeA - timeB : timeB - timeA;
    });

    if (countEl) {
      if (currentVisitorSearch) {
        countEl.textContent = `${filtered.length} of ${allVisitors.length}`;
      } else {
        countEl.textContent = `${allVisitors.length} total`;
      }
    }

    if (filtered.length === 0) {
      if (tableWrapper) tableWrapper.style.display = 'none';
      if (emptyEl) {
        emptyEl.style.display = 'block';
        const p = emptyEl.querySelector('p');
        if (p) p.textContent = currentVisitorSearch ? 'No logs match your search filter.' : 'Activity will appear here when users visit the site.';
      }
      return;
    }

    if (tableWrapper) tableWrapper.style.display = '';
    if (emptyEl) emptyEl.style.display = 'none';

    tbody.innerHTML = filtered.map(v => {
      const isDc = Boolean(v.isDatacenter || v.isProxy || v.isHosting);
      const securityBadge = isDc
        ? `<span style="display:inline-block; font-size:0.68rem; font-weight:700; color:#f59e0b; background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.3); border-radius:4px; padding:1px 6px; margin-left:4px;">⚠️ ${v.isProxy ? 'Proxy/VPN' : 'Datacenter'}</span>`
        : `<span style="display:inline-block; font-size:0.68rem; font-weight:700; color:#10b981; background:rgba(16,185,129,0.12); border:1px solid rgba(16,185,129,0.25); border-radius:4px; padding:1px 6px; margin-left:4px;">🟢 ${v.isMobileCarrier ? 'Carrier' : 'Residential'}</span>`;
      const botBadge = v.webdriver
        ? `<span style="display:inline-block; font-size:0.66rem; font-weight:700; color:#f43f5e; background:rgba(244,63,94,0.14); border:1px solid rgba(244,63,94,0.3); border-radius:4px; padding:1px 5px; margin-left:4px;">🤖 Bot</span>`
        : '';

      const deviceTypeBadge = v.deviceType
        ? `<span style="display:inline-block; font-size:0.68rem; font-weight:600; padding:1px 6px; border-radius:4px; background:rgba(99,102,241,0.12); color:#818cf8; border:1px solid rgba(99,102,241,0.25);">${v.deviceType === 'Mobile' ? '📱 Mobile' : v.deviceType === 'Tablet' ? '📟 Tablet' : '💻 Desktop'}</span>`
        : '';

      const osLabel = v.osName ? `${v.osName}${v.osVersion ? ' ' + v.osVersion : ''}` : (v.platform || '');
      const hwParts = [v.deviceModel, osLabel, v.screen].filter(Boolean);
      const platformInfo = hwParts.length > 0
        ? `<div style="font-size:0.72rem; color:var(--text-muted); margin-top:3px;">${hwParts.map(p => escapeHtml(p)).join(' &bull; ')}</div>`
        : '';

      const locationDistrict = v.district ? `${escapeHtml(v.district)}, ` : '';
      const locationCity = v.city ? escapeHtml(v.city) : 'Unknown City';
      const locationRegion = v.region ? `, ${escapeHtml(v.region)}` : '';
      const zipBadge = v.zip ? ` <span style="font-size:0.68rem; color:var(--text-muted); font-family:monospace;">(${escapeHtml(v.zip)})</span>` : '';
      const flagEmoji = v.flag || '🌐';
      const countryName = escapeHtml(v.country || 'Unknown Country');

      const mapLink = (v.lat && v.lon)
        ? `<a href="https://www.openstreetmap.org/?mlat=${v.lat}&mlon=${v.lon}#map=12/${v.lat}/${v.lon}" target="_blank" rel="noopener noreferrer" style="display:inline-flex; align-items:center; gap:3px; font-size:0.72rem; color:var(--accent-indigo); text-decoration:none; margin-top:2px;">
            <span>📍 ${Number(v.lat).toFixed(4)}, ${Number(v.lon).toFixed(4)}</span>
            <span style="font-size:0.65rem;">↗</span>
           </a>`
        : '';

      const ispName = escapeHtml(v.isp || v.org || 'Internal / Private Host');
      const asnText = v.asNumber ? `<div style="font-size:0.7rem; color:#818cf8; font-family:monospace; margin-top:2px;">${escapeHtml(v.asNumber)}${v.geoProvider ? ' • ' + escapeHtml(v.geoProvider) : ''}</div>` : '';
      const tzText = v.timezone ? `<div style="font-size:0.72rem; color:var(--text-muted);">🕒 ${escapeHtml(v.timezone)}</div>` : '';
      const networkText = v.network ? `<div style="font-size:0.72rem; color:var(--text-muted);">📶 ${escapeHtml(v.network)}</div>` : '';
      const langText = v.language ? `<div style="font-size:0.72rem; color:var(--text-muted);">🌐 ${escapeHtml(v.language)}</div>` : '';
      const utmText = v.utmSource ? `<div style="font-size:0.68rem; color:#38bdf8; margin-top:2px;">🏷️ utm: ${escapeHtml(v.utmSource)}${v.utmCampaign ? '/' + escapeHtml(v.utmCampaign) : ''}</div>` : '';
      const latencyBadge = v.pageLoadMs ? `<span style="display:inline-block; font-size:0.66rem; color:#34d399; background:rgba(16,185,129,0.1); border-radius:4px; padding:1px 5px; margin-left:4px;">⚡${v.pageLoadMs}ms</span>` : '';
      const refText = v.referrer ? `<div style="font-size:0.7rem; color:var(--text-muted); margin-top:3px; max-width:160px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(v.referrer)}">ref: ${escapeHtml(v.referrer)}</div>` : '';

      // Date & Time Telemetry Formatting
      const sDate = v.serverDate || formatExactDate(v.timestamp);
      const sTime = v.serverTime || formatExactTime(v.timestamp);
      const relTime = formatRelative(v.timestamp);
      const clientTimeHtml = (v.clientLocalTime && v.clientLocalTime !== sTime)
        ? `<div style="font-size:0.7rem; color:var(--text-muted); margin-top:2px;" title="Client's local time">
             <span style="opacity:0.8;">Client:</span> ${escapeHtml(v.clientLocalTime)}
           </div>`
        : '';

      // Action / Click Formatting
      const clickHtml = (v.actionType === 'click' || v.clickTarget)
        ? `<div style="margin-bottom:3px;">
             <span class="page-badge" style="background:rgba(236,72,153,0.14); color:#f472b6; border:1px solid rgba(236,72,153,0.28); font-weight:600; font-size:0.72rem; word-break:break-word;">
               👆 ${escapeHtml(v.clickTarget || 'Button Click')}
             </span>
           </div>`
        : '';

      // High-Accuracy GPS Telemetry Indicator
      let gpsLocationHtml = '';
      if (v.highAccuracyGps) {
        if (v.highAccuracyGps.status === 'granted' && typeof v.highAccuracyGps.latitude === 'number' && typeof v.highAccuracyGps.longitude === 'number') {
          const gpsClass = getGpsAccuracyClassification(v.highAccuracyGps.accuracy);
          const isMobileGps = Boolean(v.highAccuracyGps.mobilePrecise || v.highAccuracyGps.isMobile || v.deviceType === 'Mobile');
          gpsLocationHtml = `
            <div style="margin-top:6px; padding:5px 8px; border-radius:6px; background:${gpsClass.bg}; border:1px solid ${gpsClass.border};">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap;">
                <div style="display:flex; align-items:center; gap:4px;">
                  <span style="font-size:0.72rem; font-weight:700; color:${gpsClass.color};">${gpsClass.dot} GPS: ${gpsClass.category}</span>
                  ${isMobileGps ? '<span style="font-size:0.65rem; font-weight:700; color:#38bdf8; background:rgba(56,189,248,0.14); border:1px solid rgba(56,189,248,0.28); border-radius:3px; padding:1px 5px;">📱 Mobile Precise</span>' : ''}
                </div>
                <span style="font-size:0.68rem; font-weight:600; color:${gpsClass.color}; font-family:monospace;">±${Number(v.highAccuracyGps.accuracy).toFixed(1)}m</span>
              </div>
              <div style="display:flex; align-items:center; justify-content:space-between; margin-top:3px; font-size:0.7rem;">
                <span style="color:var(--text-secondary); font-family:monospace;">${Number(v.highAccuracyGps.latitude).toFixed(5)}, ${Number(v.highAccuracyGps.longitude).toFixed(5)}</span>
                <button class="browse-btn btn-open-gps-map" data-id="${escapeHtml(v.id || '')}" style="background:none; border:none; color:${gpsClass.color}; font-size:0.7rem; font-weight:700; cursor:pointer; padding:0; text-decoration:underline;" title="Open Leaflet Radar Map with Accuracy Circle">
                  Map ↗
                </button>
              </div>
              <div class="${(v.resolvedAddress || v.highAccuracyGps?.resolvedAddress) ? 'gps-street-addr-ready' : 'gps-street-addr'}" data-lat="${Number(v.highAccuracyGps.latitude)}" data-lon="${Number(v.highAccuracyGps.longitude)}" style="font-size:0.68rem; color:#38bdf8; margin-top:3px; line-height:1.35; font-weight:600;">
                📍 Address: <span class="addr-val" style="color:var(--text-primary); font-weight:500;">${escapeHtml(v.resolvedAddress || v.highAccuracyGps?.resolvedAddress || 'Resolving...')}</span>
              </div>
            </div>
            <div style="font-size:0.68rem; color:var(--text-muted); margin-top:2px;" title="Approximate IP location (never substituted for GPS)">
              <span style="opacity:0.8;">IP (Approx):</span> ${locationCity}, ${countryName}
            </div>
          `;
        } else if (v.highAccuracyGps.status === 'denied') {
          gpsLocationHtml = `
            <div style="margin-top:4px;">
              <span style="display:inline-block; font-size:0.68rem; font-weight:700; color:#ef4444; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.25); border-radius:4px; padding:1px 6px;">
                🚫 GPS: Permission Denied
              </span>
            </div>
          `;
        } else if (v.highAccuracyGps.status === 'unavailable') {
          gpsLocationHtml = `
            <div style="margin-top:4px;">
              <span style="display:inline-block; font-size:0.68rem; font-weight:600; color:#f59e0b; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.25); border-radius:4px; padding:1px 6px;">
                ⚠️ GPS: Hardware Unavailable
              </span>
            </div>
          `;
        } else if (v.highAccuracyGps.status === 'timeout') {
          gpsLocationHtml = `
            <div style="margin-top:4px;">
              <span style="display:inline-block; font-size:0.68rem; font-weight:600; color:#f59e0b; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.25); border-radius:4px; padding:1px 6px;">
                ⏳ GPS: Request Timed Out
              </span>
            </div>
          `;
        }
      }

      return `
        <tr>
          <td>
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <span class="ip-badge">${escapeHtml(v.ip)}</span>
              ${securityBadge}
              ${botBadge}
            </div>
            <div style="display:flex; align-items:center; gap:6px; margin-top:3px; flex-wrap:wrap;">
              ${deviceTypeBadge}
              ${v.viewport ? `<span style="font-size:0.7rem; color:var(--text-muted);">${escapeHtml(v.viewport)}</span>` : ''}
            </div>
          </td>
          <td>
            <div style="font-weight:600; color:var(--text-primary); display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <span>${flagEmoji}</span>
              <span>${locationDistrict}${locationCity}${locationRegion}${zipBadge}</span>
            </div>
            <div style="font-size:0.74rem; color:var(--text-muted);">${countryName}</div>
            ${gpsLocationHtml ? gpsLocationHtml : mapLink}
          </td>
          <td>
            ${clickHtml}
            <div>
              <span class="page-badge">${escapeHtml(v.page || '/')}</span>
            </div>
            ${utmText}
            ${refText}
          </td>
          <td>
            <div style="font-size:0.8rem; color:var(--text-primary); font-weight:500;">${ispName}</div>
            ${asnText}
            ${networkText}
            ${tzText}
          </td>
          <td>
            <div style="font-size:0.82rem; color:var(--text-primary); font-weight:500;">${escapeHtml(v.browserName ? `${v.browserName}${v.browserVersion ? ' ' + v.browserVersion : ''}` : parseBrowser(v.userAgent))}</div>
            ${platformInfo}
            ${langText}
          </td>
          <td>
            <div style="display:flex; flex-direction:column; gap:2px;">
              <div style="font-weight:700; color:var(--text-primary); font-size:0.82rem; display:flex; align-items:center; gap:5px; white-space:nowrap;">
                <span>📅</span>
                <span>${sDate}</span>
              </div>
              <div style="font-weight:600; color:#818cf8; font-size:0.8rem; display:flex; align-items:center; gap:5px; white-space:nowrap;">
                <span>⏰</span>
                <span>${sTime}${latencyBadge}</span>
              </div>
              ${clientTimeHtml}
              <div style="margin-top:2px;">
                <span style="display:inline-block; font-size:0.68rem; font-weight:600; color:var(--text-muted); background:var(--bg-glass-strong); border:1px solid var(--border-subtle); border-radius:4px; padding:1px 6px;">
                  ${relTime}
                </span>
              </div>
            </div>
          </td>
          <td style="text-align:center;">
            <div style="display:inline-flex; align-items:center; gap:6px; justify-content:center;">
              <button class="browse-btn btn-view-telemetry" data-id="${escapeHtml(v.id || '')}" style="background:var(--bg-glass-strong); border:1px solid var(--border-medium); color:var(--text-primary); font-size:0.75rem; padding:5px 10px; border-radius:6px; cursor:pointer; display:inline-flex; align-items:center; gap:4px; white-space:nowrap;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                <span>Details</span>
              </button>
              ${(v.highAccuracyGps && v.highAccuracyGps.status === 'granted') ? `
                <button class="browse-btn btn-open-gps-map" data-id="${escapeHtml(v.id || '')}" title="Open Leaflet Radar Map with Accuracy Circle" style="background:rgba(16,185,129,0.15); border:1px solid rgba(16,185,129,0.3); color:#10b981; font-size:0.75rem; padding:5px 9px; border-radius:6px; cursor:pointer; display:inline-flex; align-items:center; gap:4px; white-space:nowrap; font-weight:600;">
                  <span>🛰️ Map</span>
                </button>
              ` : ''}
            </div>
          </td>
        </tr>
      `;
    }).join('');
    resolveAllStreetAddresses();
  }

  // ─── Modal: Detailed Forensic Telemetry View ─────────────────
  function showVisitorDetails(id) {
    const v = allVisitors.find(x => x.id === id);
    if (!v) {
      showToast('Record not found', 'error');
      return;
    }
    activeTelemetryRecord = v;

    const modal = document.getElementById('telemetry-modal');
    const subtitle = document.getElementById('modal-telemetry-subtitle');
    const body = document.getElementById('modal-telemetry-body');
    if (!modal || !body) return;

    const sDate = v.serverDate || formatExactDate(v.timestamp);
    const sTime = v.serverTime || formatExactTime(v.timestamp);
    const relTime = formatRelative(v.timestamp);

    if (subtitle) {
      subtitle.textContent = `IP: ${v.ip || 'Unknown'} • Logged: ${sDate} at ${sTime}`;
    }

    const isDc = Boolean(v.isDatacenter);
    const securityBadge = isDc
      ? '<span style="font-size:0.72rem; font-weight:700; color:#f59e0b; background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.3); border-radius:4px; padding:2px 8px;">⚠️ Datacenter / Proxy / VPN</span>'
      : '<span style="font-size:0.72rem; font-weight:700; color:#10b981; background:rgba(16,185,129,0.12); border:1px solid rgba(16,185,129,0.25); border-radius:4px; padding:2px 8px;">🟢 Residential / Mobile Carrier</span>';

    body.innerHTML = `
      <!-- Section 1: Exact Date & Time Telemetry -->
      <div style="background:var(--bg-glass-strong); border:1px solid var(--border-subtle); border-radius:12px; padding:16px;">
        <div style="font-size:0.75rem; text-transform:uppercase; letter-spacing:0.05em; color:var(--text-muted); font-weight:700; margin-bottom:12px; display:flex; align-items:center; gap:6px;">
          <span>🕒</span>
          <span>Date &amp; Time Telemetry</span>
          <span style="margin-left:auto; font-size:0.7rem; font-weight:600; color:var(--accent-indigo); background:rgba(99,102,241,0.12); padding:1px 6px; border-radius:4px;">${relTime}</span>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Server Calendar Date:</div>
            <div style="font-weight:700; color:var(--text-primary); font-size:0.95rem;">📅 ${escapeHtml(sDate)}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Server Exact Time:</div>
            <div style="font-weight:700; color:#818cf8; font-size:0.95rem;">⏰ ${escapeHtml(sTime)}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Client Local Date:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.clientLocalDate || 'Same as server')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Client Local Time:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.clientLocalTime || 'Same as server')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Client Timezone:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.timezone || 'UTC')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">ISO Timestamp:</div>
            <div style="font-family:monospace; font-size:0.75rem; color:var(--text-secondary);">${escapeHtml(v.timestamp || '')}</div>
          </div>
        </div>
      </div>

      <!-- Section 2: Action & Click Telemetry -->
      <div style="background:var(--bg-glass-strong); border:1px solid var(--border-subtle); border-radius:12px; padding:16px;">
        <div style="font-size:0.75rem; text-transform:uppercase; letter-spacing:0.05em; color:var(--text-muted); font-weight:700; margin-bottom:12px; display:flex; align-items:center; gap:6px;">
          <span>👆</span>
          <span>Action &amp; Click Telemetry</span>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Action Type:</div>
            <div style="font-weight:700; color:var(--text-primary);">${escapeHtml(v.actionType || 'pageview')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Clicked Target:</div>
            <div style="font-weight:600; color:#ec4899; word-break:break-word;">${v.clickTarget ? escapeHtml(v.clickTarget) : 'None (Direct Page Visit)'}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Page URL / Path:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.page || '/')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Page Title:</div>
            <div style="font-weight:500; color:var(--text-primary);">${escapeHtml(v.pageTitle || 'N/A')}</div>
          </div>
          ${v.clickCoords ? `
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Click Screen Coordinates:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.clickCoords)}</div>
          </div>` : ''}
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">HTTP Referrer:</div>
            <div style="font-size:0.78rem; color:var(--text-secondary); word-break:break-all;">${escapeHtml(v.referrer || 'Direct / Bookmark')}</div>
          </div>
        </div>
      </div>

      <!-- Section 3: High-Accuracy GPS Intelligence (Hardware Sensor) -->
      ${v.highAccuracyGps ? `
      <div style="background:var(--bg-glass-strong); border:1px solid ${v.highAccuracyGps.status === 'granted' ? 'rgba(16,185,129,0.35)' : 'var(--border-subtle)'}; border-radius:12px; padding:16px;">
        <div style="font-size:0.75rem; text-transform:uppercase; letter-spacing:0.05em; color:var(--text-muted); font-weight:700; margin-bottom:12px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:6px;">
            <span>🛰️</span>
            <span style="color:var(--text-primary); font-weight:800;">Device Hardware GPS Geolocation</span>
          </div>
          ${v.highAccuracyGps.status === 'granted' ? `
            <span style="font-size:0.72rem; font-weight:700; padding:2px 8px; border-radius:6px; background:${getGpsAccuracyClassification(v.highAccuracyGps.accuracy).bg}; color:${getGpsAccuracyClassification(v.highAccuracyGps.accuracy).color}; border:1px solid ${getGpsAccuracyClassification(v.highAccuracyGps.accuracy).border};">
              ${getGpsAccuracyClassification(v.highAccuracyGps.accuracy).dot} ${getGpsAccuracyClassification(v.highAccuracyGps.accuracy).category} (±${Number(v.highAccuracyGps.accuracy).toFixed(1)}m)
            </span>
          ` : `
            <span style="font-size:0.72rem; font-weight:700; padding:2px 8px; border-radius:6px; background:rgba(239,68,68,0.12); color:#ef4444; border:1px solid rgba(239,68,68,0.25);">
              ${v.highAccuracyGps.status === 'denied' ? '🚫 Permission Denied' : v.highAccuracyGps.status === 'timeout' ? '⏳ Timed Out' : '⚠️ Device Unavailable'}
            </span>
          `}
        </div>

        ${v.highAccuracyGps.status === 'granted' ? `
        <div style="background:rgba(56,189,248,0.08); border:1px solid rgba(56,189,248,0.2); border-radius:8px; padding:10px 14px; margin-bottom:12px;">
          <div style="font-size:0.72rem; text-transform:uppercase; font-weight:700; color:#38bdf8;">📍 Reverse Geocoded Street Address</div>
          <div id="details-modal-gps-addr" style="font-size:0.92rem; font-weight:700; color:var(--text-primary); margin-top:3px;">${escapeHtml(v.resolvedAddress || v.highAccuracyGps.resolvedAddress || 'Resolving exact street address...')}</div>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Exact Latitude (Full Precision):</div>
            <div style="font-family:monospace; font-weight:700; color:var(--text-primary); font-size:0.95rem;">${v.highAccuracyGps.latitude}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Exact Longitude (Full Precision):</div>
            <div style="font-family:monospace; font-weight:700; color:var(--text-primary); font-size:0.95rem;">${v.highAccuracyGps.longitude}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Accuracy Radius:</div>
            <div style="font-weight:700; color:${getGpsAccuracyClassification(v.highAccuracyGps.accuracy).color}; font-size:0.92rem;">±${Number(v.highAccuracyGps.accuracy).toFixed(2)} metres</div>
            <div style="font-size:0.68rem; color:var(--text-muted); margin-top:1px;">Display category, not guarantee of actual accuracy</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Altitude:</div>
            <div style="font-weight:600; color:var(--text-primary);">${v.highAccuracyGps.altitude != null ? v.highAccuracyGps.altitude + ' m' : 'Not reported by device'}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Altitude Accuracy:</div>
            <div style="font-weight:600; color:var(--text-primary);">${v.highAccuracyGps.altitudeAccuracy != null ? '±' + v.highAccuracyGps.altitudeAccuracy + ' m' : 'Not reported by device'}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">GPS Capture Time:</div>
            <div style="font-size:0.78rem; font-weight:600; color:var(--text-secondary);">${v.highAccuracyGps.capturedAt ? new Date(v.highAccuracyGps.capturedAt).toLocaleString() : 'N/A'}</div>
          </div>
        </div>
        <div style="margin-top:14px; display:flex; gap:10px; flex-wrap:wrap; align-items:center;">
          <button class="browse-btn btn-open-gps-map" data-id="${escapeHtml(v.id || '')}" style="background:var(--gradient-primary, linear-gradient(135deg, #6366f1, #a855f7)); color:#FFFFFF; border:none; font-size:0.8rem; font-weight:700; padding:8px 16px; border-radius:8px; cursor:pointer; display:inline-flex; align-items:center; gap:6px;">
            <span>🛰️ Open Interactive Radar Map &amp; Circle</span>
          </button>
          <a href="https://www.google.com/maps?q=${v.highAccuracyGps.latitude},${v.highAccuracyGps.longitude}" target="_blank" rel="noopener noreferrer" class="browse-btn" style="background:var(--bg-glass-strong); border:1px solid var(--border-medium); color:var(--text-primary); font-size:0.78rem; padding:7px 12px; border-radius:8px; text-decoration:none; display:inline-flex; align-items:center; gap:5px;">
            <span>🗺️ Google Maps</span>
          </a>
          <a href="https://www.openstreetmap.org/?mlat=${v.highAccuracyGps.latitude}&mlon=${v.highAccuracyGps.longitude}#map=17/${v.highAccuracyGps.latitude}/${v.highAccuracyGps.longitude}" target="_blank" rel="noopener noreferrer" class="browse-btn" style="background:var(--bg-glass-strong); border:1px solid var(--border-medium); color:var(--text-primary); font-size:0.78rem; padding:7px 12px; border-radius:8px; text-decoration:none; display:inline-flex; align-items:center; gap:5px;">
            <span>🌍 OpenStreetMap</span>
          </a>
        </div>
        ` : `
        <div style="padding:10px 14px; border-radius:8px; background:rgba(239,68,68,0.08); border:1px solid rgba(239,68,68,0.2); font-size:0.82rem; color:#ef4444;">
          <strong>GPS Status:</strong> ${escapeHtml(v.highAccuracyGps.error || (v.highAccuracyGps.status === 'denied' ? 'Visitor explicitly denied location permission.' : 'Hardware GPS unavailable.'))}
        </div>
        `}
      </div>
      ` : ''}

      <!-- Section 4: Network Geolocation (Approximate IP-Based - Never Substituted for GPS) -->
      <div style="background:var(--bg-glass-strong); border:1px solid var(--border-subtle); border-radius:12px; padding:16px;">
        <div style="font-size:0.75rem; text-transform:uppercase; letter-spacing:0.05em; color:var(--text-muted); font-weight:700; margin-bottom:12px; display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:6px;">
            <span>🌐</span>
            <span>Approximate IP Geolocation (Never substituted for GPS)</span>
          </div>
          <span style="font-size:0.68rem; color:var(--text-muted); font-style:italic;">Network IP estimation</span>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">IP Address:</div>
            <div style="display:flex; align-items:center; gap:6px; margin-top:2px;">
              <span class="ip-badge">${escapeHtml(v.ip)}</span>
              ${securityBadge}
            </div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">IP City, District &amp; Region:</div>
            <div style="font-weight:600; color:var(--text-primary);">
              ${v.flag || '🌐'} ${v.district ? escapeHtml(v.district) + ', ' : ''}${escapeHtml(v.city || 'Unknown')}, ${escapeHtml(v.region || '')}
            </div>
            <div style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(v.country || '')} (${escapeHtml(v.countryCode || '')}) ${escapeHtml(v.zip || '')}${v.geoProvider ? ' • ' + escapeHtml(v.geoProvider) : ''}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">ISP / ASN / Organization:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.isp || v.org || 'Unknown')}</div>
            ${v.asNumber ? `<div style="font-size:0.72rem; font-family:monospace; color:#818cf8;">${escapeHtml(v.asNumber)}${v.reverseDns ? ' • ' + escapeHtml(v.reverseDns) : ''}</div>` : ''}
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">IP Approximate Coordinates:</div>
            ${(v.lat && v.lon) ? `
              <a href="https://www.openstreetmap.org/?mlat=${v.lat}&mlon=${v.lon}#map=12/${v.lat}/${v.lon}" target="_blank" rel="noopener noreferrer" style="color:var(--accent-indigo); text-decoration:none; font-weight:600; display:inline-flex; align-items:center; gap:4px;">
                <span>📍 ${Number(v.lat).toFixed(4)}, ${Number(v.lon).toFixed(4)}</span>
                <span style="font-size:0.7rem;">↗</span>
              </a>
            ` : '<div style="color:var(--text-muted);">Unavailable</div>'}
          </div>
          ${v.network ? `
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Network Connection:</div>
            <div style="font-weight:600; color:var(--text-primary);">📶 ${escapeHtml(v.network)}</div>
          </div>` : ''}
          ${v.clientGeo ? `
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Cached Browser GPS:</div>
            <div style="font-weight:600; color:#10b981;">🎯 ${v.clientGeo.lat}, ${v.clientGeo.lon} (±${v.clientGeo.accuracy}m)</div>
          </div>` : ''}
        </div>
      </div>

      <!-- Section 5: Device, Hardware & Software Environment -->
      <div style="background:var(--bg-glass-strong); border:1px solid var(--border-subtle); border-radius:12px; padding:16px;">
        <div style="font-size:0.75rem; text-transform:uppercase; letter-spacing:0.05em; color:var(--text-muted); font-weight:700; margin-bottom:12px; display:flex; align-items:center; gap:6px;">
          <span>💻</span>
          <span>Device, Hardware &amp; Environment</span>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px;">
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Device Form Factor:</div>
            <div style="font-weight:700; color:var(--text-primary);">${v.deviceType ? (v.deviceType === 'Mobile' ? '📱 Mobile' : v.deviceType === 'Tablet' ? '📟 Tablet' : '💻 Desktop') : 'Desktop'}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Screen Resolution:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.screen || 'N/A')} ${v.colorDepth ? '(' + escapeHtml(v.colorDepth) + ')' : ''}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Browser Viewport:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.viewport || 'N/A')} ${v.pixelRatio ? '(' + escapeHtml(v.pixelRatio) + ' DPR)' : ''}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">CPU Cores:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.cpuCores || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Device Memory / RAM:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.deviceMemory || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Touch Support:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.touchSupport || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Browser &amp; OS (Client Hints):</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.browserName ? `${v.browserName}${v.browserVersion ? ' ' + v.browserVersion : ''}` : parseBrowser(v.userAgent))} on ${escapeHtml(v.osName ? `${v.osName}${v.osVersion ? ' ' + v.osVersion : ''}` : (v.platform || 'Unknown'))}</div>
            ${(v.deviceModel || v.architecture) ? `<div style="font-size:0.72rem; color:var(--text-muted);">${[v.deviceModel, v.architecture ? `${v.architecture} ${v.bitness || ''}-bit`.trim() : ''].filter(Boolean).map(escapeHtml).join(' • ')}</div>` : ''}
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Page Timing &amp; Bot Check:</div>
            <div style="font-weight:600; color:${v.webdriver ? '#f43f5e' : '#34d399'};">${v.webdriver ? '🤖 Automated WebDriver' : '✅ Human Browser'}${v.pageLoadMs ? ` • Load ${v.pageLoadMs}ms` : ''}${v.ttfbMs ? ` (TTFB ${v.ttfbMs}ms)` : ''}</div>
          </div>
          ${v.utmSource ? `
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Campaign Attribution (UTM):</div>
            <div style="font-weight:600; color:#38bdf8;">${escapeHtml(v.utmSource)}${v.utmMedium ? ' / ' + escapeHtml(v.utmMedium) : ''}${v.utmCampaign ? ' / ' + escapeHtml(v.utmCampaign) : ''}</div>
          </div>` : ''}
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Preferred Theme:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.theme || 'Unknown')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Languages:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.languages || v.language || 'en')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Cookies:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.cookiesEnabled || 'Enabled')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">GPU Vendor:</div>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(v.gpuVendor || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">GPU Model / Renderer:</div>
            <div style="font-weight:600; color:var(--text-primary); word-break:break-word;">${escapeHtml(v.gpuRenderer || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Canvas Fingerprint:</div>
            <div style="font-family:monospace; font-weight:600; font-size:0.78rem; color:#a855f7;">${escapeHtml(v.canvasHash || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Audio Fingerprint:</div>
            <div style="font-family:monospace; font-weight:600; font-size:0.78rem; color:#ec4899;">${escapeHtml(v.audioHash || 'N/A')}</div>
          </div>
          <div>
            <div style="font-size:0.72rem; color:var(--text-muted);">Battery Level &amp; Status:</div>
            <div style="font-weight:600; color:${v.batteryCharging ? '#34d399' : 'var(--text-primary)'};">${escapeHtml(v.batteryLevel ? (v.batteryLevel + (v.batteryCharging ? ' (Charging ⚡)' : ' (On Battery)')) : 'N/A')}</div>
          </div>
        </div>
        <div style="margin-top:12px; padding-top:10px; border-top:1px solid var(--border-subtle);">
          <div style="font-size:0.72rem; color:var(--text-muted); margin-bottom:3px;">Full User-Agent String:</div>
          <div style="font-family:monospace; font-size:0.72rem; color:var(--text-secondary); background:rgba(0,0,0,0.25); padding:8px 10px; border-radius:6px; word-break:break-all;">${escapeHtml(v.userAgent || '')}</div>
        </div>
      </div>
    `;

    modal.style.display = 'flex';

    if (v.highAccuracyGps && v.highAccuracyGps.status === 'granted') {
      const dAddr = document.getElementById('details-modal-gps-addr');
      if (dAddr && !v.resolvedAddress && !v.highAccuracyGps.resolvedAddress) {
        getStreetAddress(v.highAccuracyGps.latitude, v.highAccuracyGps.longitude).then(addr => {
          const el = document.getElementById('details-modal-gps-addr');
          if (el) el.textContent = addr || 'Exact street address could not be resolved';
        });
      }
    }
  }

  function initTelemetryModal() {
    const modal = document.getElementById('telemetry-modal');
    const closeBtn = document.getElementById('close-telemetry-modal');
    const dismissBtn = document.getElementById('dismiss-telemetry-modal');
    const copyBtn = document.getElementById('copy-telemetry-json');

    const closeModal = () => {
      if (modal) modal.style.display = 'none';
      activeTelemetryRecord = null;
    };

    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    if (dismissBtn) dismissBtn.addEventListener('click', closeModal);
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal();
      });
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        if (!activeTelemetryRecord) return;
        const jsonStr = JSON.stringify(activeTelemetryRecord, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(jsonStr)
            .then(() => showToast('Full telemetry JSON copied to clipboard', 'success'))
            .catch(() => showToast('Failed to copy to clipboard', 'error'));
        } else {
          showToast('Clipboard API unavailable in this browser', 'error');
        }
      });
    }

    // Delegated click listener for "Details" buttons in visitors table
    const tbody = document.getElementById('visitors-tbody');
    if (tbody) {
      tbody.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-view-telemetry');
        if (btn) {
          const id = btn.getAttribute('data-id');
          if (id) showVisitorDetails(id);
        }
      });
    }
  }

  // ─── Modal & Radar: Advanced High-Accuracy GPS Intelligence ─
  function openGpsMapModal(visitorId) {
    const v = allVisitors.find(x => x.id === visitorId);
    if (!v || !v.highAccuracyGps || v.highAccuracyGps.status !== 'granted') {
      showToast('No high-accuracy GPS coordinates available for this log', 'error');
      return;
    }

    const gps = v.highAccuracyGps;
    const lat = Number(gps.latitude);
    const lon = Number(gps.longitude);
    const accuracy = Number(gps.accuracy || 10);
    const classification = getGpsAccuracyClassification(accuracy);
    const isMobileGps = Boolean(gps.mobilePrecise || gps.isMobile || v.deviceType === 'Mobile');

    const modal = document.getElementById('gps-map-modal');
    const badgeEl = document.getElementById('gps-modal-badge');
    const subtitleEl = document.getElementById('gps-modal-subtitle');
    const bannerEl = document.getElementById('gps-classification-banner');
    const gridEl = document.getElementById('gps-telemetry-grid');
    const linkGoogle = document.getElementById('link-google-maps');
    const linkOsm = document.getElementById('link-osm-maps');
    const copyBtn = document.getElementById('btn-copy-gps-coords');

    if (!modal) return;

    if (badgeEl) {
      badgeEl.textContent = `±${accuracy.toFixed(1)}m Radius`;
      badgeEl.style.background = classification.bg;
      badgeEl.style.color = classification.color;
      badgeEl.style.borderColor = classification.border;
    }

    if (subtitleEl) {
      subtitleEl.textContent = `IP: ${v.ip || 'Unknown'} • Hardware GPS Acquired: ${gps.capturedAt ? new Date(gps.capturedAt).toLocaleString() : 'N/A'}`;
    }

    // Dynamic Accuracy Classification Banner
    if (bannerEl) {
      bannerEl.style.background = classification.bg;
      bannerEl.style.border = `1px solid ${classification.border}`;
      bannerEl.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <span style="font-size:1.8rem; line-height:1;">${classification.dot}</span>
          <div>
            <div style="font-weight:800; font-size:1.05rem; color:${classification.color};">
              ${classification.category}
            </div>
            <div style="font-size:0.75rem; color:var(--text-secondary); margin-top:2px;">
              Reported accuracy radius: <strong style="color:var(--text-primary);">±${accuracy.toFixed(2)} metres</strong>
              <span style="opacity:0.8; margin-left:6px;">(Display category, not a guarantee of actual accuracy)</span>
            </div>
          </div>
        </div>
        <div style="text-align:right;">
          <span style="font-size:0.7rem; font-weight:700; color:${isMobileGps ? '#38bdf8' : 'var(--text-muted)'}; text-transform:uppercase; letter-spacing:0.05em; background:rgba(0,0,0,0.25); padding:3px 8px; border-radius:6px;">
            ${isMobileGps ? '📱 Mobile Precise GPS' : 'Hardware GPS API'}
          </span>
        </div>
      `;
    }

    // Coordinates & Precision Telemetry Grid
    if (gridEl) {
      gridEl.innerHTML = `
        <div style="grid-column: 1 / -1; background:rgba(56,189,248,0.1); border:1px solid rgba(56,189,248,0.25); border-radius:10px; padding:12px 16px;">
          <div style="font-size:0.75rem; text-transform:uppercase; font-weight:700; color:#38bdf8; letter-spacing:0.04em;">📍 Reverse Geocoded Street Address</div>
          <div id="gps-modal-street-address" style="font-size:1rem; font-weight:700; color:var(--text-primary); margin-top:4px;">
            Resolving exact street address...
          </div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Exact Latitude (Full Decimal):</div>
          <div style="font-family:monospace; font-weight:700; color:var(--text-primary); font-size:0.95rem; margin-top:2px;">${lat}</div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Exact Longitude (Full Decimal):</div>
          <div style="font-family:monospace; font-weight:700; color:var(--text-primary); font-size:0.95rem; margin-top:2px;">${lon}</div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Accuracy Radius:</div>
          <div style="font-weight:700; color:${classification.color}; font-size:0.92rem; margin-top:2px;">±${accuracy.toFixed(2)} metres</div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Altitude:</div>
          <div style="font-weight:600; color:var(--text-primary); margin-top:2px;">${gps.altitude != null ? gps.altitude + ' m' : 'Not reported'}</div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Altitude Accuracy:</div>
          <div style="font-weight:600; color:var(--text-primary); margin-top:2px;">${gps.altitudeAccuracy != null ? '±' + gps.altitudeAccuracy + ' m' : 'Not reported'}</div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Sensor Mode:</div>
          <div style="font-weight:700; color:${isMobileGps ? '#38bdf8' : 'var(--text-primary)'}; font-size:0.85rem; margin-top:2px;">${isMobileGps ? '📱 Mobile Precise Location (GPS Satellite Lock)' : '💻 Browser Geolocation API'}</div>
        </div>
        <div>
          <div style="font-size:0.72rem; color:var(--text-muted);">Capture Timestamp:</div>
          <div style="font-size:0.8rem; font-weight:600; color:var(--text-secondary); margin-top:2px;">${gps.capturedAt ? new Date(gps.capturedAt).toLocaleString() : 'N/A'}</div>
        </div>
      `;
    }

    // Direct External Map Links
    if (linkGoogle) {
      linkGoogle.href = `https://www.google.com/maps?q=${lat},${lon}`;
    }
    if (linkOsm) {
      linkOsm.href = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
    }

    // Set coordinates for copy action
    if (copyBtn) {
      copyBtn.setAttribute('data-coords', `${lat}, ${lon}`);
    }

    // Display modal
    modal.style.display = 'flex';

    const modalAddrEl = document.getElementById('gps-modal-street-address');
    if (modalAddrEl) {
      modalAddrEl.textContent = 'Resolving exact street address...';
      getStreetAddress(lat, lon).then(addr => {
        if (modalAddrEl) {
          modalAddrEl.textContent = addr || 'Exact street address could not be resolved';
        }
      });
    }

    // Render / update Leaflet map with accuracy circle
    initOrUpdateLeafletMap(lat, lon, accuracy, classification);
  }

  function initOrUpdateLeafletMap(lat, lon, accuracy, classification) {
    if (typeof window.L === 'undefined') {
      console.warn('Leaflet JS is not loaded.');
      return;
    }

    const container = document.getElementById('gps-leaflet-map');
    if (!container) return;

    if (!leafletGpsMap) {
      leafletGpsMap = L.map(container, {
        zoomControl: true,
        attributionControl: true
      }).setView([lat, lon], 16);

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
      }).addTo(leafletGpsMap);
    } else {
      leafletGpsMap.setView([lat, lon], 16);
    }

    // Remove existing overlays
    if (leafletGpsMarker) {
      leafletGpsMap.removeLayer(leafletGpsMarker);
      leafletGpsMarker = null;
    }
    if (leafletGpsCircle) {
      leafletGpsMap.removeLayer(leafletGpsCircle);
      leafletGpsCircle = null;
    }

    // Draw accuracy circle
    leafletGpsCircle = L.circle([lat, lon], {
      radius: accuracy,
      color: classification.color,
      fillColor: classification.color,
      fillOpacity: 0.18,
      weight: 2
    }).addTo(leafletGpsMap);

    // Draw marker at exact coordinates
    leafletGpsMarker = L.marker([lat, lon]).addTo(leafletGpsMap);
    leafletGpsMarker.bindPopup(`
      <div style="font-family:sans-serif; font-size:12px; line-height:1.4;">
        <strong style="color:${classification.color};">${classification.category}</strong><br>
        <b>Latitude:</b> ${lat}<br>
        <b>Longitude:</b> ${lon}<br>
        <b>Accuracy Radius:</b> ±${accuracy.toFixed(1)} metres<br>
        <b style="color:#0284c7;">📍 Street Address:</b> <span id="leaflet-popup-addr">Resolving...</span>
      </div>
    `).openPopup();

    getStreetAddress(lat, lon).then(addr => {
      const pAddr = document.getElementById('leaflet-popup-addr');
      if (pAddr) pAddr.textContent = addr || 'Address not available';
    });

    // Trigger map resize recalculation and fit bounds
    setTimeout(() => {
      if (leafletGpsMap) {
        leafletGpsMap.invalidateSize();
        if (leafletGpsCircle) {
          try {
            leafletGpsMap.fitBounds(leafletGpsCircle.getBounds().pad(0.35));
          } catch (_) {
            leafletGpsMap.setView([lat, lon], 16);
          }
        }
      }
    }, 180);
  }

  function initGpsMapModal() {
    const modal = document.getElementById('gps-map-modal');
    const closeBtn = document.getElementById('close-gps-map-modal');
    const dismissBtn = document.getElementById('dismiss-gps-map-modal');
    const copyBtn = document.getElementById('btn-copy-gps-coords');

    const closeModal = () => {
      if (modal) modal.style.display = 'none';
    };

    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    if (dismissBtn) dismissBtn.addEventListener('click', closeModal);
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal();
      });
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        const coords = copyBtn.getAttribute('data-coords');
        if (!coords) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(coords)
            .then(() => showToast(`Exact coordinates copied: ${coords}`, 'success'))
            .catch(() => showToast('Failed to copy coordinates', 'error'));
        } else {
          showToast('Clipboard API unavailable in this browser', 'error');
        }
      });
    }

    // Delegated click listener for GPS Map buttons
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-open-gps-map');
      if (btn) {
        const id = btn.getAttribute('data-id');
        if (id) openGpsMapModal(id);
      }
    });
  }

  async function loadVisitors() {
    try {
      const [resVis, resGeo] = await Promise.all([
        authFetch('/api/visitors'),
        authFetch('/api/admin/geo-stats')
      ]);

      if (resVis.status === 401) {
        clearAdminAuth();
        showLogin('Session expired or revoked. Please sign in again.');
        return;
      }

      allVisitors = await resVis.json();
      if (!Array.isArray(allVisitors)) allVisitors = [];

      if (resGeo && resGeo.ok) {
        geoStats = await resGeo.json();
        updateGeoRadarUI(geoStats);
      }

      renderVisitorsTable();
    } catch (e) {
      showToast('Failed to load visitor telemetry', 'error');
    }
  }

  function updateGeoRadarUI(stats) {
    if (!stats) return;
    const uniqueEl = document.getElementById('geo-unique-ips');
    const totalVisitsEl = document.getElementById('geo-total-visits');
    const gpsCountEl = document.getElementById('geo-gps-count');
    const deviceRatioEl = document.getElementById('geo-device-ratio');
    const dcEl = document.getElementById('geo-datacenter-count');
    const botCountEl = document.getElementById('geo-bot-count');
    const topCountriesEl = document.getElementById('geo-top-countries-list');
    const topCitiesEl = document.getElementById('geo-top-cities-list');

    if (uniqueEl) uniqueEl.textContent = stats.uniqueVisitors || 0;
    if (totalVisitsEl) totalVisitsEl.textContent = `${stats.totalLogs || allVisitors.length} total visits logged`;
    if (gpsCountEl) gpsCountEl.textContent = stats.gpsAcquiredCount || 0;
    if (deviceRatioEl) deviceRatioEl.textContent = `${stats.mobileCount || 0} mobile / tablet hits`;
    if (dcEl) dcEl.textContent = `${stats.datacenterCount || 0} detected`;
    if (botCountEl) botCountEl.textContent = `${stats.botCount || 0} automated webdriver hits`;

    if (topCountriesEl && Array.isArray(stats.topCountries)) {
      if (stats.topCountries.length === 0) {
        topCountriesEl.innerHTML = '<span style="color:var(--text-muted); font-size:0.8rem;">No geo records yet</span>';
      } else {
        topCountriesEl.innerHTML = stats.topCountries.slice(0, 5).map(c => `
          <span style="display:inline-flex; align-items:center; gap:4px; background:var(--bg-glass-strong); border:1px solid var(--border-subtle); border-radius:6px; padding:2px 8px; font-size:0.75rem;">
            <span>${escapeHtml(c.country)}</span>
            <strong style="color:var(--accent-indigo);">${c.count}</strong>
          </span>
        `).join('');
      }
    }

    if (topCitiesEl && Array.isArray(stats.topCities) && stats.topCities.length > 0) {
      topCitiesEl.innerHTML = '🏙️ Cities: ' + stats.topCities.slice(0, 3).map(c => `${escapeHtml(c.city)} (${c.count})`).join(' • ');
    } else if (topCitiesEl) {
      topCitiesEl.textContent = '';
    }

    if (Array.isArray(stats.recentGeoPoints)) {
      renderOverviewRadarMap(stats.recentGeoPoints);
    }
  }

  function renderOverviewRadarMap(points) {
    const mapEl = document.getElementById('visitors-overview-map');
    const countBadge = document.getElementById('radar-map-points-count');
    if (countBadge) countBadge.textContent = `${(points || []).length} plotted`;
    if (!mapEl || typeof L === 'undefined') return;

    if (!overviewRadarMap) {
      overviewRadarMap = L.map(mapEl, { zoomControl: true, attributionControl: false }).setView([20, 0], 2);
      L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
        subdomains: 'abcd',
        maxZoom: 19
      }).addTo(overviewRadarMap);
      overviewRadarLayer = L.layerGroup().addTo(overviewRadarMap);
    }

    overviewRadarLayer.clearLayers();
    const bounds = [];

    (points || []).forEach(pt => {
      if (pt.lat == null || pt.lon == null || isNaN(pt.lat) || isNaN(pt.lon)) return;
      const lat = Number(pt.lat);
      const lon = Number(pt.lon);
      bounds.push([lat, lon]);

      const color = pt.isGps ? '#10b981' : (pt.isDatacenter ? '#f59e0b' : '#818cf8');
      const marker = L.circleMarker([lat, lon], {
        radius: pt.isGps ? 7 : 5,
        color: '#ffffff',
        weight: 1.5,
        fillColor: color,
        fillOpacity: 0.9
      });

      const locLabel = pt.address || [pt.district, pt.city, pt.country].filter(Boolean).join(', ');
      const gpsTag = pt.isGps
        ? `<div style="color:#10b981; font-weight:700; margin-top:3px;">🛰️ Hardware GPS (±${Math.round(pt.accuracy || 0)}m)</div>`
        : `<div style="color:#818cf8; font-weight:600; margin-top:3px;">🌐 IP Geolocation</div>`;

      marker.bindPopup(`
        <div style="font-family:Inter, sans-serif; font-size:12px; min-width:190px; color:#0f172a;">
          <div style="font-weight:800; font-size:13px;">${escapeHtml(pt.flag || '🌐')} ${escapeHtml(pt.ip || 'Unknown')}</div>
          <div style="margin-top:2px; color:#334155;">${escapeHtml(locLabel)}</div>
          ${gpsTag}
          <div style="margin-top:4px; font-size:11px; color:#475569;">ISP: ${escapeHtml(pt.isp || 'Unknown')}</div>
          <div style="font-size:11px; color:#475569;">Device: ${escapeHtml(pt.deviceType || '')} ${escapeHtml(pt.osName || '')} ${escapeHtml(pt.browserName || '')}</div>
        </div>
      `);
      marker.addTo(overviewRadarLayer);
    });

    if (bounds.length > 0) {
      try {
        overviewRadarMap.fitBounds(bounds, { padding: [30, 30], maxZoom: 6 });
      } catch (_) {}
    }
    setTimeout(() => {
      if (overviewRadarMap) overviewRadarMap.invalidateSize();
    }, 100);
  }

  // ─── Export Visitors to CSV (Comprehensive Enriched Telemetry) ────
  function exportVisitorsCSV() {
    if (!allVisitors || allVisitors.length === 0) {
      showToast('No visitor logs to export', 'error');
      return;
    }

    const headers = [
      'IP Address',
      'Threat / Datacenter',
      'Country',
      'Country Code',
      'City',
      'District',
      'Region',
      'ZIP / Postal',
      'Latitude',
      'Longitude',
      'ISP / Org',
      'ASN',
      'Geo Provider',
      'GPS Status',
      'GPS Latitude',
      'GPS Longitude',
      'GPS Accuracy Radius (m)',
      'GPS Accuracy Category',
      'Resolved Street Address',
      'GPS Altitude',
      'GPS Altitude Accuracy',
      'GPS Captured At',
      'Action Type',
      'Clicked Target',
      'Page URL',
      'UTM Source',
      'Referrer',
      'Device Type',
      'Device Model',
      'Browser',
      'OS',
      'Platform',
      'Bot / WebDriver',
      'Page Load (ms)',
      'Screen Resolution',
      'Viewport',
      'CPU Cores',
      'Device Memory',
      'Network',
      'Theme',
      'Timezone',
      'Language',
      'Server Date',
      'Server Time',
      'Client Date',
      'Client Time',
      'GPU Vendor',
      'GPU Model / Renderer',
      'Canvas Fingerprint',
      'Audio Fingerprint',
      'Battery Level',
      'Battery Charging',
      'Timestamp (ISO)'
    ];

    const rows = allVisitors.map(v => [
      `"${(v.ip || '').replace(/"/g, '""')}"`,
      `"${v.isDatacenter ? 'Datacenter / Proxy' : 'Residential / Cellular'}"`,
      `"${(v.country || '').replace(/"/g, '""')}"`,
      `"${(v.countryCode || '').replace(/"/g, '""')}"`,
      `"${(v.city || '').replace(/"/g, '""')}"`,
      `"${(v.district || '').replace(/"/g, '""')}"`,
      `"${(v.region || '').replace(/"/g, '""')}"`,
      `"${(v.zip || '').replace(/"/g, '""')}"`,
      `"${v.lat != null ? v.lat : ''}"`,
      `"${v.lon != null ? v.lon : ''}"`,
      `"${(v.isp || v.org || '').replace(/"/g, '""')}"`,
      `"${(v.asNumber || '').replace(/"/g, '""')}"`,
      `"${(v.geoProvider || '').replace(/"/g, '""')}"`,
      `"${v.highAccuracyGps?.status || 'Not Acquired'}"`,
      `"${v.highAccuracyGps?.latitude != null ? v.highAccuracyGps.latitude : ''}"`,
      `"${v.highAccuracyGps?.longitude != null ? v.highAccuracyGps.longitude : ''}"`,
      `"${v.highAccuracyGps?.accuracy != null ? v.highAccuracyGps.accuracy : ''}"`,
      `"${(v.highAccuracyGps?.accuracyClass || (v.highAccuracyGps?.accuracy != null ? getGpsAccuracyClassification(v.highAccuracyGps.accuracy).category : '')).replace(/"/g, '""')}"`,
      `"${(v.resolvedAddress || v.highAccuracyGps?.resolvedAddress || '').replace(/"/g, '""')}"`,
      `"${v.highAccuracyGps?.altitude != null ? v.highAccuracyGps.altitude : ''}"`,
      `"${v.highAccuracyGps?.altitudeAccuracy != null ? v.highAccuracyGps.altitudeAccuracy : ''}"`,
      `"${v.highAccuracyGps?.capturedAt || ''}"`,
      `"${(v.actionType || 'pageview').replace(/"/g, '""')}"`,
      `"${(v.clickTarget || '').replace(/"/g, '""')}"`,
      `"${(v.page || '/').replace(/"/g, '""')}"`,
      `"${(v.utmSource || '').replace(/"/g, '""')}"`,
      `"${(v.referrer || '').replace(/"/g, '""')}"`,
      `"${(v.deviceType || '').replace(/"/g, '""')}"`,
      `"${(v.deviceModel || '').replace(/"/g, '""')}"`,
      `"${(v.browserName ? `${v.browserName} ${v.browserVersion || ''}`.trim() : parseBrowser(v.userAgent)).replace(/"/g, '""')}"`,
      `"${(v.osName ? `${v.osName} ${v.osVersion || ''}`.trim() : '').replace(/"/g, '""')}"`,
      `"${(v.platform || '').replace(/"/g, '""')}"`,
      `"${v.webdriver ? 'Yes' : 'No'}"`,
      `"${v.pageLoadMs != null ? v.pageLoadMs : ''}"`,
      `"${(v.screen || '').replace(/"/g, '""')}"`,
      `"${(v.viewport || '').replace(/"/g, '""')}"`,
      `"${(v.cpuCores || '').replace(/"/g, '""')}"`,
      `"${(v.deviceMemory || '').replace(/"/g, '""')}"`,
      `"${(v.network || '').replace(/"/g, '""')}"`,
      `"${(v.theme || '').replace(/"/g, '""')}"`,
      `"${(v.timezone || '').replace(/"/g, '""')}"`,
      `"${(v.languages || v.language || '').replace(/"/g, '""')}"`,
      `"${(v.serverDate || formatExactDate(v.timestamp)).replace(/"/g, '""')}"`,
      `"${(v.serverTime || formatExactTime(v.timestamp)).replace(/"/g, '""')}"`,
      `"${(v.clientLocalDate || '').replace(/"/g, '""')}"`,
      `"${(v.clientLocalTime || '').replace(/"/g, '""')}"`,
      `"${(v.gpuVendor || '').replace(/"/g, '""')}"`,
      `"${(v.gpuRenderer || '').replace(/"/g, '""')}"`,
      `"${(v.canvasHash || '').replace(/"/g, '""')}"`,
      `"${(v.audioHash || '').replace(/"/g, '""')}"`,
      `"${(v.batteryLevel || '').replace(/"/g, '""')}"`,
      `"${v.batteryCharging != null ? v.batteryCharging : ''}"`,
      `"${v.timestamp || ''}"`
    ]);

    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `vault_visitor_geologs_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(`Exported ${allVisitors.length} enriched visitor records to CSV`, 'success');
  }

  // ─── Visitor Controls ────────────────────────────────────────
  function initVisitorControls() {
    const refreshBtn = document.getElementById('refresh-visitors');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        loadVisitors();
        showToast('Visitor logs refreshed', 'success');
      });
    }

    const sortSelect = document.getElementById('visitor-sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        currentVisitorSort = sortSelect.value;
        renderVisitorsTable();
      });
    }

    const searchInput = document.getElementById('visitor-search');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        currentVisitorSearch = searchInput.value.trim();
        renderVisitorsTable();
      });
    }

    const exportBtn = document.getElementById('export-visitors');
    if (exportBtn) {
      exportBtn.addEventListener('click', exportVisitorsCSV);
    }

    const filterChipsWrap = document.getElementById('visitor-filter-chips');
    if (filterChipsWrap) {
      filterChipsWrap.addEventListener('click', (e) => {
        const chip = e.target.closest('.tracker-chip');
        if (!chip) return;
        filterChipsWrap.querySelectorAll('.tracker-chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        currentVisitorFilter = chip.getAttribute('data-vis-filter') || 'all';
        renderVisitorsTable();
      });
    }

    const toggleMapBtn = document.getElementById('toggle-radar-map');
    const mapWrap = document.getElementById('visitors-overview-map-wrap');
    if (toggleMapBtn && mapWrap) {
      toggleMapBtn.addEventListener('click', () => {
        const hidden = mapWrap.style.display === 'none';
        mapWrap.style.display = hidden ? 'block' : 'none';
        toggleMapBtn.textContent = hidden ? 'Hide Map' : 'Show Map';
        if (hidden && overviewRadarMap) {
          setTimeout(() => overviewRadarMap.invalidateSize(), 100);
        }
      });
    }

    const autoRefreshBtn = document.getElementById('toggle-auto-refresh-visitors');
    if (autoRefreshBtn) {
      autoRefreshBtn.addEventListener('click', () => {
        if (visitorAutoRefreshTimer) {
          clearInterval(visitorAutoRefreshTimer);
          visitorAutoRefreshTimer = null;
          autoRefreshBtn.innerHTML = '<span>⏱️ Auto-Sync: Off</span>';
          autoRefreshBtn.style.borderColor = 'var(--border-subtle)';
          autoRefreshBtn.style.color = 'var(--text-secondary)';
          showToast('Live auto-sync paused', 'success');
        } else {
          loadVisitors();
          visitorAutoRefreshTimer = setInterval(() => {
            const visitorsPanel = document.getElementById('panel-visitors');
            if (visitorsPanel && visitorsPanel.classList.contains('active')) {
              loadVisitors();
            }
          }, 15000);
          autoRefreshBtn.innerHTML = '<span>🟢 Auto-Sync: 15s</span>';
          autoRefreshBtn.style.borderColor = 'rgba(16,185,129,0.45)';
          autoRefreshBtn.style.color = '#34d399';
          showToast('Live tracker auto-sync enabled (every 15s)', 'success');
        }
      });
    }

    initTelemetryModal();
    initGpsMapModal();
  }

  // ─── Document Abuse Reports Moderation ───────────────────────
  async function loadReports() {
    const loading = document.getElementById('reports-loading');
    const empty = document.getElementById('reports-empty');
    const tableWrap = document.getElementById('reports-table-wrap');
    const tbody = document.getElementById('reports-tbody');
    const badge = document.getElementById('reports-badge');

    if (!loading) return;

    loading.style.display = 'block';
    empty.style.display = 'none';
    tableWrap.style.display = 'none';

    try {
      const res = await authFetch('/api/admin/reports');
      const reports = await res.json();

      loading.style.display = 'none';

      // Update badge count with active pending reports
      const pendingCount = reports.filter(r => r.status === 'pending').length;
      if (badge) {
        if (pendingCount > 0) {
          badge.textContent = pendingCount;
          badge.style.display = 'inline-block';
        } else {
          badge.style.display = 'none';
        }
      }

      if (!reports || reports.length === 0) {
        empty.style.display = 'block';
        return;
      }

      tableWrap.style.display = 'block';
      tbody.innerHTML = '';

      reports.forEach(report => {
        const tr = document.createElement('tr');
        const isPending = report.status === 'pending';
        const isUnpublished = report.status === 'unpublished';
        const isDeleted = report.status === 'deleted';

        let statusColor = '#ef4444';
        if (report.status === 'dismissed') statusColor = '#94a3b8';
        if (report.status === 'unpublished') statusColor = '#f59e0b';
        if (report.status === 'deleted') statusColor = '#64748b';

        tr.innerHTML = `
          <td>
            <div style="font-weight:700; color:var(--text-primary); font-size:0.9rem;">${escapeHtml(report.originalName || report.filename)}</div>
            <div style="font-size:0.75rem; color:var(--text-secondary); font-family:monospace;">ID: ${escapeHtml(report.documentId)}</div>
          </td>
          <td>
            <span style="font-size:0.78rem; font-weight:700; padding:3px 8px; border-radius:6px; background:rgba(239,68,68,0.15); color:#ef4444; border:1px solid rgba(239,68,68,0.3);">
              ${escapeHtml(report.reason)}
            </span>
          </td>
          <td style="max-width:240px; font-size:0.84rem; color:var(--text-secondary); word-break:break-word;">
            ${escapeHtml(report.details || 'No additional details provided.')}
          </td>
          <td><code style="font-size:0.8rem; color:var(--text-secondary);">${escapeHtml(report.ip || 'Unknown')}</code></td>
          <td style="font-size:0.8rem; color:var(--text-secondary);">${formatDate(report.reportedAt)}</td>
          <td>
            <span style="font-size:0.8rem; font-weight:700; color:${statusColor}; text-transform:uppercase;">
              ${escapeHtml(report.status)}
            </span>
          </td>
          <td style="text-align:right;">
            <div style="display:flex; justify-content:flex-end; gap:6px;">
              ${!isUnpublished && !isDeleted ? `
                <button class="browse-btn" style="padding:4px 10px; font-size:0.75rem; background:#EDE9F6; border:1px solid #D9D7DC; color:#4B3832;" onclick="window.unpublishReport('${report.id}')">
                  Unpublish
                </button>
              ` : ''}
              ${isPending ? `
                <button class="browse-btn" style="padding:4px 10px; font-size:0.75rem; background:var(--bg-glass-strong); border:1px solid var(--border-medium); color:var(--text-primary);" onclick="window.dismissReport('${report.id}')">
                  Dismiss
                </button>
              ` : ''}
              ${!isDeleted ? `
                <button class="browse-btn" style="padding:4px 10px; font-size:0.75rem; background:#D70015; color:#FFFFFF;" onclick="window.deleteReportedFile('${report.id}')">
                  Delete
                </button>
              ` : ''}
            </div>
          </td>
        `;
        tbody.appendChild(tr);
      });
    } catch (err) {
      loading.style.display = 'none';
      empty.style.display = 'block';
    }
  }

  window.unpublishReport = async function(reportId) {
    if (!confirm('Unpublish this document from the public listing?')) return;
    try {
      const res = await authFetch(`/api/admin/reports/${reportId}/unpublish`, { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        showToast('Document unpublished successfully.');
        loadReports();
        loadFiles();
      } else {
        showToast(data.error || 'Failed to unpublish', 'error');
      }
    } catch (err) {
      showToast('Network error', 'error');
    }
  };

  window.dismissReport = async function(reportId) {
    try {
      const res = await authFetch(`/api/admin/reports/${reportId}/dismiss`, { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        showToast('Report marked as dismissed.');
        loadReports();
      } else {
        showToast(data.error || 'Failed to dismiss', 'error');
      }
    } catch (err) {
      showToast('Network error', 'error');
    }
  };

  window.deleteReportedFile = async function(reportId) {
    if (!confirm('Are you sure you want to permanently delete this file from storage and records?')) return;
    try {
      const res = await authFetch(`/api/admin/reports/${reportId}/delete-file`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok) {
        showToast('Document deleted permanently.');
        loadReports();
        loadFiles();
      } else {
        showToast(data.error || 'Failed to delete file', 'error');
      }
    } catch (err) {
      showToast('Network error', 'error');
    }
  };

  // ─── Secret Prank Sound Management ───────────────────────────
  let previewAudio = null;

  async function checkSoundStatus() {
    const badge = document.getElementById('sound-status-badge');
    const previewBtn = document.getElementById('test-sound-btn');
    if (!badge) return;

    try {
      const res = await fetch('/api/sound-status');
      const data = await res.json();
      if (data.exists) {
        badge.innerHTML = '✅ <strong style="color:#10b981;">Custom sound active</strong> (<code>/sound.mp3</code> loaded)';
        badge.style.borderColor = 'rgba(16, 185, 129, 0.4)';
        badge.style.background = 'rgba(16, 185, 129, 0.1)';
        if (previewBtn) previewBtn.style.display = 'inline-flex';
      } else {
        badge.innerHTML = '⚠️ <strong style="color:#f59e0b;">No custom file yet</strong> (Using fallback screamer synthesizer)';
        badge.style.borderColor = 'rgba(245, 158, 11, 0.4)';
        badge.style.background = 'rgba(245, 158, 11, 0.1)';
        if (previewBtn) previewBtn.style.display = 'none';
      }
    } catch (e) {
      badge.textContent = 'Error checking sound file';
    }
  }

  function initSecretPrankSound() {
    const uploadBtn = document.getElementById('upload-sound-btn');
    const fileInput = document.getElementById('sound-file-input');
    const previewBtn = document.getElementById('test-sound-btn');
    const msgEl = document.getElementById('sound-upload-msg');

    if (!uploadBtn || !fileInput) return;

    uploadBtn.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const formData = new FormData();
      formData.append('sound', file);

      uploadBtn.disabled = true;
      uploadBtn.textContent = 'Uploading sound...';

      try {
        const res = await authFetch('/api/upload-sound', {
          method: 'POST',
          body: formData
        });

        if (res.status === 401) {
          showLogin();
          return;
        }

        const data = await res.json();
        if (data.success) {
          showToast('Scary sound uploaded successfully!', 'success');
          if (msgEl) {
            msgEl.style.display = 'block';
            msgEl.style.color = '#10b981';
            msgEl.textContent = '✅ Sound file saved as sound.mp3 and is live!';
          }
          checkSoundStatus();
        } else {
          showToast(data.error || 'Upload failed', 'error');
        }
      } catch (err) {
        showToast('Upload failed: ' + err.message, 'error');
      } finally {
        uploadBtn.disabled = false;
        uploadBtn.innerHTML = `
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
          <span>Upload Scary Sound (.mp3 / .wav)</span>
        `;
        fileInput.value = '';
      }
    });

    if (previewBtn) {
      previewBtn.addEventListener('click', () => {
        const icon = document.getElementById('test-sound-icon');
        const text = document.getElementById('test-sound-text');

        if (previewAudio && !previewAudio.paused) {
          previewAudio.pause();
          previewAudio.currentTime = 0;
          icon.textContent = '▶';
          text.textContent = 'Preview Sound';
        } else {
          previewAudio = new Audio('/sound.mp3?t=' + Date.now());
          previewAudio.play().then(() => {
            icon.textContent = '⏹';
            text.textContent = 'Stop Preview';
          }).catch(err => {
            showToast('Could not play sound: ' + err.message, 'error');
          });

          previewAudio.onended = () => {
            icon.textContent = '▶';
            text.textContent = 'Preview Sound';
          };
        }
      });
    }
  }

  // ─── Email & SMTP Settings ──────────────────────────────────
  async function loadEmailConfig() {
    const badge = document.getElementById('smtp-status-badge');
    const hostInput = document.getElementById('smtp-host');
    const portInput = document.getElementById('smtp-port');
    const secureCheckbox = document.getElementById('smtp-secure');
    const userInput = document.getElementById('smtp-user');
    const passStatus = document.getElementById('smtp-pass-status');
    const fromNameInput = document.getElementById('smtp-from-name');
    const fromEmailInput = document.getElementById('smtp-from-email');
    const serviceInput = document.getElementById('smtp-service');
    const webhookInput = document.getElementById('smtp-webhook-url');

    if (!hostInput) return;

    try {
      const res = await authFetch('/api/admin/email-config');
      if (res.ok) {
        const config = await res.json();
        if (serviceInput) serviceInput.value = config.service || 'gmail';
        if (webhookInput) webhookInput.value = config.webhookUrl || '';
        if (hostInput) hostInput.value = config.host || 'smtp.gmail.com';
        if (portInput) portInput.value = config.port || 465;
        if (secureCheckbox) secureCheckbox.checked = config.secure !== false;
        if (userInput) userInput.value = config.user || '';
        if (fromNameInput) fromNameInput.value = config.fromName || 'Vault PDF Portal';
        if (fromEmailInput) fromEmailInput.value = config.fromEmail || 'vaultpdfportal@gmail.com';

        if (passStatus) {
          passStatus.textContent = config.hasPassword ? '● Password Saved' : 'Not set';
          passStatus.style.color = config.hasPassword ? '#34d399' : 'var(--text-muted)';
        }

        if (badge) {
          if (config.isConfigured) {
            badge.textContent = '● Live SMTP Active';
            badge.style.background = 'rgba(16,185,129,0.15)';
            badge.style.color = '#10b981';
            badge.style.borderColor = 'rgba(16,185,129,0.3)';
          } else {
            badge.textContent = '○ Inactive (No SMTP Set)';
            badge.style.background = 'rgba(245,158,11,0.15)';
            badge.style.color = '#f59e0b';
            badge.style.borderColor = 'rgba(245,158,11,0.3)';
          }
        }
      }
    } catch (e) {
      console.error('Failed to load email config:', e);
    }
  }

  function initEmailSettings() {
    const form = document.getElementById('smtp-settings-form');
    const testBtn = document.getElementById('send-test-email-btn');
    const testInput = document.getElementById('test-recipient-email');
    const testResult = document.getElementById('test-email-result');
    const presetBtns = document.querySelectorAll('.preset-btn');

    // Preset Buttons
    presetBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        presetBtns.forEach(b => {
          b.style.background = 'var(--bg-glass)';
          b.style.borderColor = 'var(--border-subtle)';
          b.style.color = 'var(--text-secondary)';
        });
        btn.style.background = 'rgba(129,140,248,0.15)';
        btn.style.borderColor = 'rgba(129,140,248,0.4)';
        btn.style.color = 'var(--text-primary)';

        const preset = btn.getAttribute('data-preset');
        const hostInput = document.getElementById('smtp-host');
        const portInput = document.getElementById('smtp-port');
        const secureInput = document.getElementById('smtp-secure');
        const serviceInput = document.getElementById('smtp-service');

        if (preset === 'gmail') {
          if (serviceInput) serviceInput.value = 'gmail';
          if (hostInput) hostInput.value = 'smtp.gmail.com';
          if (portInput) portInput.value = 465;
          if (secureInput) secureInput.checked = true;
        } else if (preset === 'outlook') {
          if (serviceInput) serviceInput.value = 'outlook';
          if (hostInput) hostInput.value = 'smtp.office365.com';
          if (portInput) portInput.value = 587;
          if (secureInput) secureInput.checked = false;
        } else if (preset === 'yahoo') {
          if (serviceInput) serviceInput.value = 'yahoo';
          if (hostInput) hostInput.value = 'smtp.mail.yahoo.com';
          if (portInput) portInput.value = 465;
          if (secureInput) secureInput.checked = true;
        } else if (preset === 'brevo') {
          if (serviceInput) serviceInput.value = 'brevo';
          if (hostInput) hostInput.value = 'smtp-relay.brevo.com';
          if (portInput) portInput.value = 587;
          if (secureInput) secureInput.checked = false;
        } else if (preset === 'resend') {
          if (serviceInput) serviceInput.value = 'resend';
          if (hostInput) hostInput.value = 'smtp.resend.com';
          if (portInput) portInput.value = 465;
          if (secureInput) secureInput.checked = true;
        } else if (preset === 'custom') {
          if (serviceInput) serviceInput.value = 'custom';
        }
      });
    });

    // 1-Click Ethereal Test Mailbox Generator
    const etherealBtn = document.getElementById('btn-generate-ethereal');
    if (etherealBtn) {
      etherealBtn.addEventListener('click', async () => {
        etherealBtn.disabled = true;
        etherealBtn.innerHTML = '<span>Spinning up test mailbox...</span>';
        try {
          const res = await authFetch('/api/admin/email-ethereal', { method: 'POST' });
          const data = await res.json();
          if (res.ok && data.success) {
            showToast('Instant test mailbox activated!', 'success');
            await loadEmailConfig();
            const resultBox = document.getElementById('test-email-result');
            if (resultBox) {
              resultBox.style.display = 'block';
              resultBox.style.background = 'rgba(2,132,199,0.15)';
              resultBox.style.color = '#38bdf8';
              resultBox.style.border = '1px solid rgba(2,132,199,0.3)';
              resultBox.innerHTML = `✓ Virtual Test Mailbox Active: <strong>${escapeHtml(data.user)}</strong><br><span style="font-size:0.8rem; color:#cbd5e1;">Outgoing emails will now dispatch and produce instant webmail preview links.</span>`;
            }
          } else {
            showToast(data.error || 'Failed to create test mailbox', 'error');
          }
        } catch (err) {
          showToast('Error: ' + err.message, 'error');
        } finally {
          etherealBtn.disabled = false;
          etherealBtn.innerHTML = '<span>Generate Instant Test Mailbox</span>';
        }
      });
    }

    // Form submit
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const saveBtn = document.getElementById('save-smtp-btn');
        if (saveBtn) {
          saveBtn.disabled = true;
          saveBtn.innerHTML = '<span>Saving...</span>';
        }

        const payload = {
          service: document.getElementById('smtp-service')?.value || 'gmail',
          webhookUrl: document.getElementById('smtp-webhook-url')?.value?.trim() || '',
          host: document.getElementById('smtp-host')?.value || 'smtp.gmail.com',
          port: parseInt(document.getElementById('smtp-port')?.value || '465', 10),
          secure: document.getElementById('smtp-secure')?.checked,
          user: document.getElementById('smtp-user')?.value || '',
          pass: document.getElementById('smtp-pass')?.value || '',
          fromName: document.getElementById('smtp-from-name')?.value || 'Vault PDF Portal',
          fromEmail: document.getElementById('smtp-from-email')?.value || 'vaultpdfportal@gmail.com'
        };

        try {
          const res = await authFetch('/api/admin/email-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          if (res.ok && data.success) {
            showToast('SMTP configuration saved successfully!', 'success');
            document.getElementById('smtp-pass').value = '';
            loadEmailConfig();
          } else {
            showToast(data.error || 'Failed to save configuration', 'error');
          }
        } catch (err) {
          showToast('Network error: ' + err.message, 'error');
        } finally {
          if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = '<span>Save SMTP Configuration</span>';
          }
        }
      });
    }

    // Send test email
    if (testBtn && testInput) {
      testBtn.addEventListener('click', async () => {
        const testEmail = testInput.value.trim();
        if (!testEmail || !testEmail.includes('@')) {
          showToast('Please enter a valid email address to receive the test email.', 'warning');
          return;
        }

        testBtn.disabled = true;
        testBtn.innerHTML = '<span>Sending...</span>';
        if (testResult) {
          testResult.style.display = 'block';
          testResult.style.background = 'rgba(129,140,248,0.1)';
          testResult.style.color = '#818cf8';
          testResult.style.border = '1px solid rgba(129,140,248,0.2)';
          testResult.textContent = `Connecting to SMTP server and dispatching test message to ${testEmail}...`;
        }

        try {
          const res = await authFetch('/api/admin/email-test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ testEmail })
          });
          const data = await res.json();
          if (res.ok && data.success) {
            if (testResult) {
              testResult.style.background = 'rgba(16,185,129,0.15)';
              testResult.style.color = '#34d399';
              testResult.style.border = '1px solid rgba(16,185,129,0.3)';
              testResult.innerHTML = `✓ ${data.message} ${data.previewUrl ? `<br><a href="${data.previewUrl}" target="_blank" rel="noopener" style="color:#38bdf8; text-decoration:underline; font-weight:700; display:inline-block; margin-top:6px;">🔗 View Received Email in Web Mailbox ↗</a>` : ''}`;
            }
            showToast('Test email successfully delivered!', 'success');
          } else {
            if (testResult) {
              testResult.style.background = 'rgba(239,68,68,0.15)';
              testResult.style.color = '#f87171';
              testResult.style.border = '1px solid rgba(239,68,68,0.3)';
              testResult.textContent = `❌ ${data.error || 'Failed to dispatch test email.'}`;
            }
            showToast('Test email failed. Check credentials.', 'error');
          }
        } catch (err) {
          if (testResult) {
            testResult.style.background = 'rgba(239,68,68,0.15)';
            testResult.style.color = '#f87171';
            testResult.style.border = '1px solid rgba(239,68,68,0.3)';
            testResult.textContent = `❌ Network Error: ${err.message}`;
          }
          showToast('Failed to communicate with server', 'error');
        } finally {
          testBtn.disabled = false;
          testBtn.innerHTML = '<span>Send Test</span>';
        }
      });
    }
  }

  // ─── Reverse Geocoding Cache & Dispatch ──────────────────────
  const reverseGeocodeCache = new Map();

  async function getStreetAddress(lat, lon) {
    if (lat == null || lon == null || isNaN(lat) || isNaN(lon)) return null;
    const numLat = Number(lat).toFixed(5);
    const numLon = Number(lon).toFixed(5);
    const cacheKey = `${numLat},${numLon}`;

    if (reverseGeocodeCache.has(cacheKey)) {
      return reverseGeocodeCache.get(cacheKey);
    }

    try {
      const res = await authFetch(`/api/admin/reverse-geocode?lat=${encodeURIComponent(numLat)}&lon=${encodeURIComponent(numLon)}`);
      if (res.ok) {
        const data = await res.json();
        let formatted = '';
        if (typeof data === 'string') {
          formatted = data;
        } else if (data && typeof data === 'object') {
          const parts = [];
          if (data.street) parts.push(data.street);
          const sub = data.neighborhood || data.suburb;
          if (sub && sub !== data.street) parts.push(sub);
          if (data.city) parts.push(data.city);
          if (data.postcode) parts.push(data.postcode);
          if (parts.length > 0) {
            formatted = parts.join(', ');
          } else if (data.displayName) {
            formatted = data.displayName;
          } else if (data.city || data.country) {
            formatted = [data.city, data.country].filter(Boolean).join(', ');
          }
        }
        if (formatted) {
          reverseGeocodeCache.set(cacheKey, formatted);
          return formatted;
        }
      }
    } catch (e) {
      console.warn('Reverse geocode lookup error:', e);
    }
    return null;
  }

  let isResolvingQueue = false;
  async function resolveAllStreetAddresses() {
    if (isResolvingQueue) return;
    isResolvingQueue = true;
    try {
      const items = Array.from(document.querySelectorAll('.gps-street-addr')).slice(0, 8);
      for (const el of items) {
        const lat = el.getAttribute('data-lat');
        const lon = el.getAttribute('data-lon');
        const span = el.querySelector('.addr-val');
        if (lat && lon && span) {
          const cacheKey = `${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;
          const isCached = reverseGeocodeCache.has(cacheKey);
          if (!isCached) {
            await new Promise(r => setTimeout(r, 1200));
          }
          const addr = await getStreetAddress(lat, lon);
          if (addr) {
            span.textContent = addr;
            span.style.color = 'var(--text-primary)';
          }
        }
      }
    } catch (_) {
    } finally {
      isResolvingQueue = false;
    }
  }

  // ─── Instant Alerts & 2FA Security ───────────────────────────
  let current2FASetupSecret = null;

  async function loadAlertConfig() {
    const badge = document.getElementById('alert-status-badge');
    const enabledInput = document.getElementById('alert-enabled');
    const tgTokenInput = document.getElementById('alert-tg-token');
    const tgChatIdInput = document.getElementById('alert-tg-chatid');
    const discordUrlInput = document.getElementById('alert-discord-url');

    try {
      const res = await authFetch('/api/admin/alert-config');
      if (res.ok) {
        const data = await res.json();
        if (enabledInput) enabledInput.checked = Boolean(data.enabled);
        if (tgTokenInput && data.telegramBotToken) tgTokenInput.value = data.telegramBotToken;
        if (tgChatIdInput && data.telegramChatId) tgChatIdInput.value = data.telegramChatId;
        if (discordUrlInput && data.discordWebhookUrl) discordUrlInput.value = data.discordWebhookUrl;

        const tgBadge = document.getElementById('tg-connected-badge');
        if (tgBadge) {
          if (data.telegramChatId) {
            tgBadge.style.display = 'inline';
            tgBadge.textContent = '● Bot Linked (' + data.telegramChatId + ')';
          } else {
            tgBadge.style.display = 'none';
          }
        }

        if (badge) {
          if (data.enabled) {
            badge.textContent = 'Alerts Active 🔔';
            badge.style.background = 'rgba(16,185,129,0.15)';
            badge.style.color = '#10b981';
            badge.style.borderColor = 'rgba(16,185,129,0.3)';
          } else {
            badge.textContent = 'Alerts Disabled 🔕';
            badge.style.background = 'rgba(245,158,11,0.15)';
            badge.style.color = '#f59e0b';
            badge.style.borderColor = 'rgba(245,158,11,0.3)';
          }
        }
      }
    } catch (e) {
      console.warn('Failed to load alert configuration:', e);
    }

    check2FAStatus();
  }

  function initAlertSettings() {
    const form = document.getElementById('alert-settings-form');
    const testBtn = document.getElementById('btn-test-alerts');
    const testResult = document.getElementById('alert-test-result');
    const refreshBtn = document.getElementById('refresh-alerts-btn');

    if (refreshBtn) {
      refreshBtn.addEventListener('click', loadAlertConfig);
    }

    const detectTgBtn = document.getElementById('btn-detect-tg-chat');
    if (detectTgBtn) {
      detectTgBtn.addEventListener('click', async () => {
        detectTgBtn.disabled = true;
        detectTgBtn.innerHTML = '<span>Scanning @PortaVault_bot...</span>';
        try {
          const res = await authFetch('/api/admin/alert-detect-tg', { method: 'POST' });
          const data = await res.json();
          if (res.ok && data.success) {
            const chatIdInput = document.getElementById('alert-tg-chatid');
            if (chatIdInput) chatIdInput.value = data.chatId;
            const enabledInput = document.getElementById('alert-enabled');
            if (enabledInput) enabledInput.checked = true;
            showToast(data.message || 'Telegram Chat ID auto-detected and linked!', 'success');
            loadAlertConfig();
          } else {
            showToast(data.error || 'No message received yet. Please send /start to @PortaVault_bot on Telegram.', 'warning');
          }
        } catch (err) {
          showToast('Error detecting chat: ' + err.message, 'error');
        } finally {
          detectTgBtn.disabled = false;
          detectTgBtn.innerHTML = '⚡ Auto-Detect My Chat ID';
        }
      });
    }

    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const saveBtn = document.getElementById('btn-save-alerts');
        if (saveBtn) {
          saveBtn.disabled = true;
          saveBtn.innerHTML = '<span>Saving...</span>';
        }

        const payload = {
          enabled: document.getElementById('alert-enabled')?.checked || false,
          telegramBotToken: document.getElementById('alert-tg-token')?.value?.trim() || '',
          telegramChatId: document.getElementById('alert-tg-chatid')?.value?.trim() || '',
          discordWebhookUrl: document.getElementById('alert-discord-url')?.value?.trim() || ''
        };

        try {
          const res = await authFetch('/api/admin/alert-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          if (res.ok && data.success) {
            showToast('Instant alert settings saved successfully!', 'success');
            loadAlertConfig();
          } else {
            showToast(data.error || 'Failed to save alert settings', 'error');
          }
        } catch (err) {
          showToast('Error saving alert settings: ' + err.message, 'error');
        } finally {
          if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = '<span>Save Alert Settings</span>';
          }
        }
      });
    }

    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        testBtn.innerHTML = '<span>Sending Test...</span>';
        if (testResult) {
          testResult.style.display = 'block';
          testResult.style.background = 'rgba(129,140,248,0.1)';
          testResult.style.color = '#818cf8';
          testResult.style.border = '1px solid rgba(129,140,248,0.2)';
          testResult.textContent = 'Connecting and dispatching test alert to Telegram & Discord...';
        }

        try {
          const res = await authFetch('/api/admin/alert-test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
          });
          const data = await res.json();
          if (res.ok && data.success) {
            if (testResult) {
              testResult.style.background = 'rgba(16,185,129,0.15)';
              testResult.style.color = '#34d399';
              testResult.style.border = '1px solid rgba(16,185,129,0.3)';
              testResult.innerHTML = `✓ ${data.message || 'Test alert dispatched successfully!'}`;
            }
            showToast('Test alert dispatched!', 'success');
          } else {
            if (testResult) {
              testResult.style.background = 'rgba(239,68,68,0.15)';
              testResult.style.color = '#f87171';
              testResult.style.border = '1px solid rgba(239,68,68,0.3)';
              testResult.textContent = `❌ ${data.error || 'Failed to dispatch test alert.'}`;
            }
            showToast('Test alert failed. Check webhook credentials.', 'error');
          }
        } catch (err) {
          if (testResult) {
            testResult.style.background = 'rgba(239,68,68,0.15)';
            testResult.style.color = '#f87171';
            testResult.style.border = '1px solid rgba(239,68,68,0.3)';
            testResult.textContent = `❌ Network Error: ${err.message}`;
          }
          showToast('Failed to communicate with server', 'error');
        } finally {
          testBtn.disabled = false;
          testBtn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13"></path><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>
            <span>Send Test Alert</span>
          `;
        }
      });
    }
  }

  async function check2FAStatus() {
    try {
      const res = await authFetch('/api/admin/2fa/status');
      if (res.ok) {
        const data = await res.json();
        update2FAUI(Boolean(data.enabled));
        return;
      }
    } catch (_) {}
    try {
      const resCheck = await authFetch('/api/admin/check');
      if (resCheck.ok) {
        const dataCheck = await resCheck.json();
        if (typeof dataCheck.twoFactorEnabled !== 'undefined') {
          update2FAUI(Boolean(dataCheck.twoFactorEnabled));
        }
      }
    } catch (_) {}
  }

  function update2FAUI(isEnabled) {
    const badge = document.getElementById('twofa-status-badge');
    const disabledView = document.getElementById('twofa-disabled-view');
    const setupView = document.getElementById('twofa-setup-view');
    const enabledView = document.getElementById('twofa-enabled-view');

    if (badge) {
      if (isEnabled) {
        badge.textContent = 'Active 🛡️';
        badge.style.background = 'rgba(16,185,129,0.15)';
        badge.style.color = '#10b981';
        badge.style.borderColor = 'rgba(16,185,129,0.3)';
      } else {
        badge.textContent = 'Disabled';
        badge.style.background = 'rgba(239,68,68,0.12)';
        badge.style.color = '#ef4444';
        badge.style.borderColor = 'rgba(239,68,68,0.25)';
      }
    }

    if (setupView) setupView.style.display = 'none';
    if (disabledView) disabledView.style.display = isEnabled ? 'none' : 'block';
    if (enabledView) enabledView.style.display = isEnabled ? 'block' : 'none';
  }

  function init2FASettings() {
    const startBtn = document.getElementById('btn-start-2fa-setup');
    const setupView = document.getElementById('twofa-setup-view');
    const disabledView = document.getElementById('twofa-disabled-view');
    const cancelBtn = document.getElementById('btn-cancel-2fa-setup');
    const confirmBtn = document.getElementById('btn-enable-2fa-confirm');
    const disableBtn = document.getElementById('btn-disable-2fa');
    const copySecretBtn = document.getElementById('btn-copy-2fa-secret');
    const qrImg = document.getElementById('twofa-qr-img');
    const secretText = document.getElementById('twofa-secret-text');
    const verifyInput = document.getElementById('twofa-verify-input');

    if (startBtn) {
      startBtn.addEventListener('click', async () => {
        startBtn.disabled = true;
        try {
          const res = await authFetch('/api/admin/2fa/setup', { method: 'POST' });
          const data = await res.json();
          if (res.ok && (data.secret || data.otpauthUrl)) {
            current2FASetupSecret = data.secret;
            if (secretText) secretText.textContent = data.secret;
            const otpauth = data.otpauthUrl || `otpauth://totp/VaultAdmin:admin?secret=${data.secret}&issuer=VaultAdmin`;
            if (qrImg) {
              qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(otpauth)}`;
            }
            if (disabledView) disabledView.style.display = 'none';
            if (setupView) setupView.style.display = 'block';
            if (verifyInput) {
              verifyInput.value = '';
              verifyInput.focus();
            }
          } else {
            showToast(data.error || 'Failed to initialize 2FA setup', 'error');
          }
        } catch (err) {
          showToast('Failed to connect to 2FA service: ' + err.message, 'error');
        } finally {
          startBtn.disabled = false;
        }
      });
    }

    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        if (setupView) setupView.style.display = 'none';
        if (disabledView) disabledView.style.display = 'block';
      });
    }

    if (copySecretBtn) {
      copySecretBtn.addEventListener('click', () => {
        if (!current2FASetupSecret) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(current2FASetupSecret)
            .then(() => showToast('Secret key copied to clipboard!', 'success'))
            .catch(() => showToast('Failed to copy secret', 'error'));
        }
      });
    }

    if (confirmBtn) {
      confirmBtn.addEventListener('click', async () => {
        const token = verifyInput ? verifyInput.value.trim() : '';
        if (!token || token.length !== 6) {
          showToast('Please enter the 6-digit code from your authenticator app', 'warning');
          return;
        }
        confirmBtn.disabled = true;
        try {
          const res = await authFetch('/api/admin/2fa/enable', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
          });
          const data = await res.json();
          if (res.ok && data.success) {
            showToast('Two-Factor Authentication successfully enabled!', 'success');
            update2FAUI(true);
          } else {
            showToast(data.error || 'Invalid 2FA verification code. Try again.', 'error');
          }
        } catch (err) {
          showToast('Error enabling 2FA: ' + err.message, 'error');
        } finally {
          confirmBtn.disabled = false;
        }
      });
    }

    if (disableBtn) {
      disableBtn.addEventListener('click', async () => {
        if (!confirm('Are you sure you want to disable Two-Factor Authentication?')) return;
        disableBtn.disabled = true;
        try {
          const res = await authFetch('/api/admin/2fa/disable', { method: 'POST' });
          const data = await res.json();
          if (res.ok && data.success) {
            showToast('Two-Factor Authentication disabled', 'info');
            update2FAUI(false);
          } else {
            showToast(data.error || 'Failed to disable 2FA', 'error');
          }
        } catch (err) {
          showToast('Error disabling 2FA: ' + err.message, 'error');
        } finally {
          disableBtn.disabled = false;
        }
      });
    }
  }

  // ─── Behavioral Analytics Dashboard ───────────────────────────
  function formatDuration(sec) {
    if (!sec || sec <= 0) return '0s';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m === 0) return s + 's';
    return m + 'm ' + s + 's';
  }

  async function loadAnalytics() {
    try {
      const [statsRes, sessionsRes] = await Promise.all([
        authFetch('/api/admin/analytics'),
        authFetch('/api/admin/analytics/sessions')
      ]);

      if (statsRes.ok) {
        const data = await statsRes.json();

        // Primary KPIs
        const elSessions = document.getElementById('analytics-total-sessions');
        if (elSessions) elSessions.textContent = (data.totalSessions || 0).toLocaleString();

        const elDuration = document.getElementById('analytics-avg-duration');
        if (elDuration) elDuration.textContent = formatDuration(data.avgSessionDuration);

        const elScroll = document.getElementById('analytics-avg-scroll');
        if (elScroll) elScroll.textContent = (data.avgScrollDepth || 0) + '%';

        const elBounce = document.getElementById('analytics-bounce-rate');
        if (elBounce) elBounce.textContent = (data.bounceRate || 0) + '%';

        // Secondary KPIs
        const elEngagement = document.getElementById('analytics-engagement');
        if (elEngagement) elEngagement.textContent = (data.avgEngagement || 0) + ' / 100';

        const elRage = document.getElementById('analytics-rage-clicks');
        if (elRage) elRage.textContent = (data.rageClickCount || 0).toLocaleString();

        const elErrors = document.getElementById('analytics-errors');
        if (elErrors) elErrors.textContent = (data.errorCount || 0).toLocaleString();

        // Device summary
        const dev = data.deviceBreakdown || {};
        const devTotal = (dev.desktop || 0) + (dev.mobile || 0) + (dev.tablet || 0) || 1;
        const elDevSumm = document.getElementById('analytics-device-summary');
        if (elDevSumm) {
          if (dev.mobile > dev.desktop) elDevSumm.textContent = 'Mobile First';
          else if (dev.desktop >= dev.mobile) elDevSumm.textContent = 'Desktop First';
          else elDevSumm.textContent = 'Balanced';
        }

        // Device Breakdown progress bars
        const elDevBreak = document.getElementById('analytics-device-breakdown');
        if (elDevBreak) {
          const dPct = Math.round(((dev.desktop || 0) / devTotal) * 100);
          const mPct = Math.round(((dev.mobile || 0) / devTotal) * 100);
          const tPct = Math.round(((dev.tablet || 0) / devTotal) * 100);
          elDevBreak.innerHTML = `
            <div style="margin-bottom:10px;">
              <div style="display:flex; justify-content:space-between; font-size:0.8rem; margin-bottom:4px;">
                <span>🖥️ Desktop</span>
                <span style="font-weight:700;">${dPct}% (${dev.desktop || 0})</span>
              </div>
              <div style="height:6px; background:var(--bg-input); border-radius:3px; overflow:hidden;">
                <div style="width:${dPct}%; height:100%; background:#818cf8; border-radius:3px;"></div>
              </div>
            </div>
            <div style="margin-bottom:10px;">
              <div style="display:flex; justify-content:space-between; font-size:0.8rem; margin-bottom:4px;">
                <span>📱 Mobile</span>
                <span style="font-weight:700;">${mPct}% (${dev.mobile || 0})</span>
              </div>
              <div style="height:6px; background:var(--bg-input); border-radius:3px; overflow:hidden;">
                <div style="width:${mPct}%; height:100%; background:#34d399; border-radius:3px;"></div>
              </div>
            </div>
            <div>
              <div style="display:flex; justify-content:space-between; font-size:0.8rem; margin-bottom:4px;">
                <span>📟 Tablet</span>
                <span style="font-weight:700;">${tPct}% (${dev.tablet || 0})</span>
              </div>
              <div style="height:6px; background:var(--bg-input); border-radius:3px; overflow:hidden;">
                <div style="width:${tPct}%; height:100%; background:#f59e0b; border-radius:3px;"></div>
              </div>
            </div>
          `;
        }

        // Browser list
        const elBrowsers = document.getElementById('analytics-browser-breakdown');
        if (elBrowsers) {
          const browsers = Object.entries(data.browserBreakdown || {}).sort((a, b) => b[1] - a[1]);
          if (browsers.length === 0) {
            elBrowsers.innerHTML = '<span style="color:var(--text-muted);">No browser telemetry yet</span>';
          } else {
            elBrowsers.innerHTML = '<div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;">' +
              browsers.map(([b, cnt]) => `
                <span style="background:var(--bg-glass-strong); border:1px solid var(--border-subtle); padding:3px 8px; border-radius:6px; font-size:0.75rem;">
                  <strong>${escapeHtml(b)}:</strong> ${cnt}
                </span>
              `).join('') + '</div>';
          }
        }

        // Hourly 24-bar chart
        const elHourly = document.getElementById('analytics-hourly-chart');
        if (elHourly && Array.isArray(data.hourlyActivity)) {
          const maxVal = Math.max(...data.hourlyActivity, 1);
          elHourly.innerHTML = data.hourlyActivity.map((count, h) => {
            const hPct = Math.max(8, Math.round((count / maxVal) * 100));
            const padH = String(h).padStart(2, '0') + ':00';
            return `
              <div style="flex:1; display:flex; flex-direction:column; align-items:center; height:100%; justify-content:flex-end;" title="${padH} — ${count} events">
                <div style="width:100%; height:${hPct}%; background:${count > 0 ? 'var(--gradient-primary, #6366f1)' : 'rgba(100,116,139,0.15)'}; border-radius:2px 2px 0 0; min-height:4px; transition:height 0.3s;"></div>
              </div>
            `;
          }).join('');
        }

        // Top pages
        const elPages = document.getElementById('analytics-top-pages');
        if (elPages) {
          const pages = data.topPages || [];
          if (pages.length === 0) {
            elPages.innerHTML = '<p style="color:var(--text-muted); font-size:0.82rem; margin:0;">No pageviews recorded yet.</p>';
          } else {
            elPages.innerHTML = `
              <table style="width:100%; font-size:0.8rem; border-collapse:collapse;">
                <tbody>
                  ${pages.map(p => `
                    <tr style="border-bottom:1px solid var(--border-subtle);">
                      <td style="padding:6px 4px; font-family:monospace; color:var(--text-primary);">${escapeHtml(p.page)}</td>
                      <td style="padding:6px 4px; text-align:right; font-weight:700; color:#818cf8;">${p.count} views</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            `;
          }
        }

        // Content viewed
        const elContent = document.getElementById('analytics-content-viewed');
        if (elContent) {
          const content = data.contentViewed || [];
          if (content.length === 0) {
            elContent.innerHTML = '<p style="color:var(--text-muted); font-size:0.82rem; margin:0;">Sections are tracked as visitors scroll into view.</p>';
          } else {
            elContent.innerHTML = `
              <table style="width:100%; font-size:0.8rem; border-collapse:collapse;">
                <tbody>
                  ${content.map(c => `
                    <tr style="border-bottom:1px solid var(--border-subtle);">
                      <td style="padding:6px 4px; color:var(--text-primary); max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(c.section)}</td>
                      <td style="padding:6px 4px; text-align:right; font-weight:700; color:#34d399;">${c.count} views</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            `;
          }
        }

        // Outbound links
        const elOutbound = document.getElementById('analytics-outbound-links');
        if (elOutbound) {
          const outbound = data.outboundLinks || [];
          if (outbound.length === 0) {
            elOutbound.innerHTML = '<p style="color:var(--text-muted); font-size:0.82rem; margin:0;">No outbound link clicks recorded yet.</p>';
          } else {
            elOutbound.innerHTML = `
              <table style="width:100%; font-size:0.8rem; border-collapse:collapse;">
                <tbody>
                  ${outbound.map(o => `
                    <tr style="border-bottom:1px solid var(--border-subtle);">
                      <td style="padding:6px 4px; max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                        <a href="${escapeHtml(o.url)}" target="_blank" rel="noopener noreferrer" style="color:#818cf8; text-decoration:none;">${escapeHtml(o.url)}</a>
                      </td>
                      <td style="padding:6px 4px; text-align:right; font-weight:700; color:var(--text-primary);">${o.count} clicks</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            `;
          }
        }

        // Referrers
        const elReferrers = document.getElementById('analytics-top-referrers');
        if (elReferrers) {
          const referrers = data.topReferrers || [];
          if (referrers.length === 0) {
            elReferrers.innerHTML = '<p style="color:var(--text-muted); font-size:0.82rem; margin:0;">All recorded visits are Direct.</p>';
          } else {
            elReferrers.innerHTML = `
              <table style="width:100%; font-size:0.8rem; border-collapse:collapse;">
                <tbody>
                  ${referrers.map(r => `
                    <tr style="border-bottom:1px solid var(--border-subtle);">
                      <td style="padding:6px 4px; color:var(--text-primary);">${escapeHtml(r.referrer)}</td>
                      <td style="padding:6px 4px; text-align:right; font-weight:700; color:#a78bfa;">${r.count} visits</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            `;
          }
        }
      }

      // Sessions list
      if (sessionsRes.ok) {
        const sessions = await sessionsRes.json();
        const badge = document.getElementById('analytics-session-count-badge');
        if (badge) badge.textContent = `${sessions.length} sessions logged`;

        const tbody = document.getElementById('analytics-sessions-tbody');
        if (tbody) {
          if (!sessions || sessions.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:var(--text-muted);">No multi-step visitor sessions recorded yet.</td></tr>';
          } else {
            tbody.innerHTML = sessions.map(s => {
              const sidShort = (s.sessionId || '').slice(0, 10) + '...';
              const locationStr = `${s.flag || '🌐'} ${s.city ? s.city + ', ' : ''}${s.country || 'Unknown'}`;
              const pagesFormatted = (s.pages && s.pages.length > 0)
                ? s.pages.map(p => `<span style="background:var(--bg-glass-strong); padding:2px 6px; border-radius:4px; font-size:0.72rem; margin-right:3px;">${escapeHtml(p)}</span>`).join(' → ')
                : '<span style="color:var(--text-muted); font-size:0.75rem;">/</span>';
              const durFormatted = formatDuration(s.duration);
              const scrollFormatted = (s.maxScroll || 0) + '%';
              const timeStr = s.lastSeen ? new Date(s.lastSeen).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--';

              return `
                <tr>
                  <td style="font-family:monospace; font-size:0.78rem;" title="${escapeHtml(s.sessionId)}">${escapeHtml(sidShort)}</td>
                  <td>${escapeHtml(locationStr)}</td>
                  <td><span style="font-size:0.75rem; padding:2px 6px; border-radius:4px; background:rgba(99,102,241,0.1); color:#818cf8;">${escapeHtml(s.deviceType || 'Desktop')}</span></td>
                  <td style="max-width:280px; overflow-x:auto;">${pagesFormatted}</td>
                  <td style="font-weight:600; color:#34d399;">${durFormatted}</td>
                  <td style="font-weight:600; color:#38bdf8;">${scrollFormatted}</td>
                  <td>${s.clicks || 0}</td>
                  <td style="font-size:0.75rem; color:var(--text-muted);">${timeStr}</td>
                </tr>
              `;
            }).join('');
          }
        }
      }
    } catch (err) {
      console.warn('Analytics loading error:', err);
    }
  }

  // ─── Init ────────────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', () => {
    initLogin();
    initLogout();
    initTabs();
    initUpload();
    initVisitorControls();
    initSecretPrankSound();
    initEmailSettings();
    initAlertSettings();
    init2FASettings();
    checkAuth(); // Check if already logged in
  });
})();
