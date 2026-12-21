import { db, STORES } from './db.js';
import { nativeBridge } from './native-bridge.js';
import { toast } from './ui.js';

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDnBO3G5xZtk3qkArp-DWUOI7aFRngCO8o',
  authDomain: 'mock-test-4ac5d.firebaseapp.com',
  projectId: 'mock-test-4ac5d',
  storageBucket: 'mock-test-4ac5d.firebasestorage.app',
  messagingSenderId: '704532603753',
  appId: '1:704532603753:web:a699e6ac03b2277a7153f8'
};

let fb = null;
let currentUser = null;
let syncState = 'offline'; // 'offline' | 'syncing' | 'synced'
const listeners = new Set();

function emit() {
  const snapshot = cloud.getStatus();
  listeners.forEach((fn) => fn(snapshot));
  updateHeaderSyncPill(snapshot);
}

function updateHeaderSyncPill(st) {
  const pill = document.getElementById('btn-sync-pill');
  const txt = document.getElementById('sync-pill-text');
  if (!pill || !txt) return;
  if (!st.enabled) {
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');
  pill.className = `sync-pill ${st.syncState === 'syncing' ? 'syncing' : st.syncState === 'synced' ? '' : 'offline'}`;
  txt.textContent = st.syncState === 'syncing' ? 'Syncing...' : st.syncState === 'synced' ? 'Synced' : 'Offline';
}

async function loadFirebaseSdk() {
  if (fb) return fb;
  const [appMod, authMod, fsMod] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js'),
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js')
  ]);
  const app = appMod.initializeApp(FIREBASE_CONFIG);
  const auth = authMod.getAuth(app);
  const firestore = fsMod.getFirestore(app);
  fb = { app, auth, firestore, authMod, fsMod };

  authMod.onAuthStateChanged(auth, (user) => {
    currentUser = user || null;
    if (user) {
      syncState = 'synced';
      emit();
      cloud.syncNow({ silent: true }).catch(() => {});
    } else {
      syncState = 'offline';
      emit();
    }
  });
  return fb;
}

export const cloud = {
  subscribe(fn) {
    listeners.add(fn);
    fn(this.getStatus());
    return () => listeners.delete(fn);
  },

  getStatus() {
    return {
      enabled: Boolean(this._enabled),
      user: currentUser ? { uid: currentUser.uid, email: currentUser.email, displayName: currentUser.displayName } : null,
      syncState,
      driveConnected: this.isDriveConnected()
    };
  },

  _enabled: false,

  async initIfEnabled() {
    this._enabled = await db.getSetting('cloud_sync_enabled', false);
    emit();
    if (!this._enabled) return;
    try {
      await loadFirebaseSdk();
    } catch (_) {
      syncState = 'offline';
      emit();
    }
  },

  async setEnabled(val) {
    this._enabled = Boolean(val);
    await db.setSetting('cloud_sync_enabled', this._enabled);
    if (this._enabled) {
      try { await loadFirebaseSdk(); } catch (err) { toast(`Cloud SDK unavailable offline: ${err.message}`, 'warn'); }
    } else {
      syncState = 'offline';
    }
    emit();
  },

  async signInEmail(email, password, { isSignUp = false, displayName = '' } = {}) {
    await this.setEnabled(true);
    const { auth, authMod } = await loadFirebaseSdk();
    if (isSignUp) {
      const cred = await authMod.createUserWithEmailAndPassword(auth, email, password);
      if (displayName) await authMod.updateProfile(cred.user, { displayName });
      currentUser = cred.user;
    } else {
      const cred = await authMod.signInWithEmailAndPassword(auth, email, password);
      currentUser = cred.user;
    }
    emit();
    await this.syncNow();
    return currentUser;
  },

  async signInGoogleWithDrive() {
    if (nativeBridge.isNative()) {
      throw new Error('Google Sign-In popup is web-only. Use Email/Password sign-in inside the Android APK.');
    }
    await this.setEnabled(true);
    const { auth, authMod } = await loadFirebaseSdk();
    const provider = new authMod.GoogleAuthProvider();
    provider.addScope('https://www.googleapis.com/auth/drive.file');
    const res = await authMod.signInWithPopup(auth, provider);
    const cred = authMod.GoogleAuthProvider.credentialFromResult(res);
    if (cred?.accessToken) this.setDriveToken(cred.accessToken);
    currentUser = res.user;
    emit();
    await this.syncNow();
    return currentUser;
  },

  async signOut() {
    this.setDriveToken('');
    if (fb?.auth) {
      await fb.authMod.signOut(fb.auth).catch(() => {});
    }
    currentUser = null;
    syncState = 'offline';
    emit();
  },

  /* ---------- LWW + TOMBSTONE SYNC FOR ZORAPH STORES ---------- */
  async syncStore(storeName, collectionName) {
    if (!fb || !currentUser) return;
    const { firestore, fsMod } = fb;
    const uid = currentUser.uid;
    const colRef = fsMod.collection(firestore, 'users', uid, collectionName);

    const [localRows, snap] = await Promise.all([
      db.getAll(storeName),
      fsMod.getDocs(colRef)
    ]);

    const localMap = new Map(localRows.map((r) => [r.id, r]));
    const remoteMap = new Map();
    snap.forEach((d) => {
      const data = d.data();
      if (data && data.id) remoteMap.set(data.id, data);
    });

    const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
    for (const id of allIds) {
      const loc = localMap.get(id);
      const rem = remoteMap.get(id);
      const locTs = loc?.updatedAt || 0;
      const remTs = rem?.updatedAt || 0;

      if (loc && (!rem || locTs > remTs)) {
        await fsMod.setDoc(fsMod.doc(firestore, 'users', uid, collectionName, id), loc);
      } else if (rem && (!loc || remTs > locTs)) {
        await db.put(storeName, rem, { preserveUpdatedAt: true });
      }
    }
  },

  async syncNow({ silent = false } = {}) {
    if (!this._enabled || !currentUser) return;
    syncState = 'syncing';
    emit();
    try {
      await this.syncStore(STORES.TESTS, 'tests');
      await this.syncStore(STORES.ATTEMPTS, 'attempts');
      await this.syncStore(STORES.BOOKMARKS, 'bookmarks');
      syncState = 'synced';
      emit();
      window.dispatchEvent(new CustomEvent('jedidiah:data-updated'));
      if (!silent) toast('Cloud sync complete', 'success');
    } catch (err) {
      syncState = 'offline';
      emit();
      if (!silent) toast(`Sync paused: ${err.message}`, 'warn');
    }
  },

  async pushSingle(storeName, collectionName, record) {
    if (!this._enabled || !currentUser || !fb) return;
    try {
      const { firestore, fsMod } = fb;
      await fsMod.setDoc(fsMod.doc(firestore, 'users', currentUser.uid, collectionName, record.id), record);
    } catch (_) {}
  },

  /* ---------- GOOGLE DRIVE PDF VAULT (WEB OAUTH) ---------- */
  getDriveToken() { return sessionStorage.getItem('jd_drive_token') || ''; },
  setDriveToken(tok) {
    if (tok) sessionStorage.setItem('jd_drive_token', tok);
    else {
      sessionStorage.removeItem('jd_drive_token');
      sessionStorage.removeItem('jd_drive_folder');
    }
    emit();
  },
  isDriveConnected() { return Boolean(this.getDriveToken()); },

  async ensureVaultFolder() {
    const token = this.getDriveToken();
    if (!token) throw new Error('Google Drive not connected.');
    const cached = sessionStorage.getItem('jd_drive_folder');
    if (cached) return cached;

    const q = encodeURIComponent("name='ExamForge_Vault' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    const search = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!search.ok) {
      if (search.status === 401) this.setDriveToken('');
      throw new Error('Drive token expired. Reconnect Google Drive in Settings.');
    }
    const data = await search.json();
    if (data.files?.length) {
      sessionStorage.setItem('jd_drive_folder', data.files[0].id);
      return data.files[0].id;
    }
    const created = await fetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ExamForge_Vault', mimeType: 'application/vnd.google-apps.folder' })
    });
    const folder = await created.json();
    sessionStorage.setItem('jd_drive_folder', folder.id);
    return folder.id;
  },

  async uploadDriveFile(fileOrBlob, filename, mimeType) {
    const token = this.getDriveToken();
    if (!token) throw new Error('Connect Google Drive first.');
    const folderId = await this.ensureVaultFolder();
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify({ name: filename, parents: [folderId], mimeType })], { type: 'application/json' }));
    form.append('file', fileOrBlob);

    const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form
    });
    if (!res.ok) {
      if (res.status === 401) this.setDriveToken('');
      throw new Error(`Drive upload failed (${res.status})`);
    }
    return res.json();
  },

  async downloadDriveBlob(fileId) {
    const token = this.getDriveToken();
    if (!token) throw new Error('Connect Google Drive to download PDFs directly.');
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      if (res.status === 401) this.setDriveToken('');
      throw new Error(`Drive download failed (${res.status})`);
    }
    return res.blob();
  }
};
