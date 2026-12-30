import { AudioEngine } from './audio.js?v=29';
import { RtcManager } from './rtc.js?v=31';

const PREFS_KEY = 'openspeak_prefs_v1';
const AUDIO_MIGRATION_VERSION = 4;
const LEGACY_CLOUD_SERVER = 'https://open-speak.onrender.com';
const DEFAULT_CLOUD_SERVER = 'https://ricardinho-speak.onrender.com';
const IS_TAURI = Boolean(
  window.__TAURI__?.core ||
    window.location.hostname === 'tauri.localhost' ||
    window.location.protocol === 'tauri:'
);
const CLIENT_TYPE = IS_TAURI ? 'desktop' : 'web';
const CLIENT_INSTANCE_ID = (() => {
  const genId = () => {
    try {
      if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    } catch {}
    return `${CLIENT_TYPE}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  };
  try {
    // No Desktop (Tauri single-instance já garante 1 processo por PC): persiste em localStorage
    // para que fechar/reabrir ou reiniciar após update nunca gere falso conflito de sessão.
    // No Navegador: persiste em sessionStorage (mantém em F5, mas gera ID distinto em cada nova aba/navegador).
    const storage = IS_TAURI ? window.localStorage : window.sessionStorage;
    const key = IS_TAURI ? 'openspeak_desktop_instance_id' : 'openspeak_tab_instance_id';
    const existing = storage?.getItem(key);
    if (existing && existing.length >= 8) return existing;
    const created = genId();
    storage?.setItem(key, created);
    return created;
  } catch {
    return genId();
  }
})();

function getDefaultServerOrigin() {
  if (!IS_TAURI && /^https?:$/i.test(window.location.protocol)) {
    return window.location.origin;
  }
  return DEFAULT_CLOUD_SERVER;
}

const DEFAULT_PREFS = {
  audioMigrationVersion: AUDIO_MIGRATION_VERSION,
  nickname: '',
  serverUrl: '',
  bookmarks: [],
  sessionsByServer: {},
  credentialsByServer: {},
  lastServerByOrigin: {},
  mode: 'vad',
  vadThreshold: 14,
  pttCode: '',
  pttLabel: '',
  muteShortcutCode: '',
  muteShortcutLabel: '',
  deafenShortcutCode: '',
  deafenShortcutLabel: '',
  inputDeviceId: 'default',
  outputDeviceId: 'default',
  noiseProfile: 'ai-gamer',
  keyboardGuard: true,
  aiSensitivity: 54,
  echoCancellation: false,
  autoGainControl: true,
  cuesEnabled: true,
  notificationMode: 'voice',
  announceNicknames: true,
  ttsVoiceURI: 'neural:pt-BR-FranciscaNeural',
  ttsVolume: 75,
  cueVolume: 75,
  masterVolume: 100,
  telemetryEnabled: true,
  telemetryScope: 'app', // 'app' | 'system'
  telemetryShowVoicePing: true,
  telemetryShowCpu: true,
  telemetryShowRam: true,
  volumesByNick: {},
  lastNonZeroVolByNick: {}
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS, bookmarks: [], sessionsByServer: {}, credentialsByServer: {} };
    const parsed = JSON.parse(raw);
    const merged = {
      ...DEFAULT_PREFS,
      ...parsed,
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      sessionsByServer: { ...(parsed.sessionsByServer || {}) },
      credentialsByServer: { ...(parsed.credentialsByServer || {}) },
      lastServerByOrigin: { ...(parsed.lastServerByOrigin || {}) },
      volumesByNick: { ...(parsed.volumesByNick || {}) },
      lastNonZeroVolByNick: { ...(parsed.lastNonZeroVolByNick || {}) }
    };
    // Migrações de áudio: desliga AEC antigo e ativa Voz Neural PT-BR por padrão
    if ((parsed.audioMigrationVersion || 0) < AUDIO_MIGRATION_VERSION) {
      if ((parsed.audioMigrationVersion || 0) < 2) {
        merged.echoCancellation = false;
        merged.aiSensitivity = 54;
      }
      if (!parsed.ttsVoiceURI) {
        merged.ttsVoiceURI = 'neural:pt-BR-FranciscaNeural';
      }
      if ((parsed.audioMigrationVersion || 0) < 4) {
        if (merged.pttCode === 'KeyV') {
          merged.pttCode = '';
          merged.pttLabel = '';
        }
        if (merged.muteShortcutCode === 'Ctrl+Shift+KeyM') {
          merged.muteShortcutCode = '';
          merged.muteShortcutLabel = '';
        }
        if (merged.deafenShortcutCode === 'Ctrl+Shift+KeyD') {
          merged.deafenShortcutCode = '';
          merged.deafenShortcutLabel = '';
        }
      }
      merged.audioMigrationVersion = AUDIO_MIGRATION_VERSION;
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
      } catch {}
    }
    // Migração automática do domínio antigo (open-speak.onrender.com -> ricardinho-speak.onrender.com)
    let domainMigrated = false;
    const isLegacyCloud = (u) =>
      typeof u === 'string' && /^https?:\/\/open-speak\.onrender\.com\/?$/i.test(u.trim());
    if (isLegacyCloud(merged.serverUrl)) {
      merged.serverUrl = DEFAULT_CLOUD_SERVER;
      domainMigrated = true;
    }
    if (merged.sessionsByServer?.[LEGACY_CLOUD_SERVER]) {
      if (!merged.sessionsByServer[DEFAULT_CLOUD_SERVER]) {
        merged.sessionsByServer[DEFAULT_CLOUD_SERVER] = merged.sessionsByServer[LEGACY_CLOUD_SERVER];
      }
      delete merged.sessionsByServer[LEGACY_CLOUD_SERVER];
      domainMigrated = true;
    }
    if (merged.credentialsByServer?.[LEGACY_CLOUD_SERVER]) {
      if (!merged.credentialsByServer[DEFAULT_CLOUD_SERVER]) {
        merged.credentialsByServer[DEFAULT_CLOUD_SERVER] = merged.credentialsByServer[LEGACY_CLOUD_SERVER];
      }
      delete merged.credentialsByServer[LEGACY_CLOUD_SERVER];
      domainMigrated = true;
    }
    if (merged.lastServerByOrigin?.[LEGACY_CLOUD_SERVER]) {
      if (!merged.lastServerByOrigin[DEFAULT_CLOUD_SERVER]) {
        merged.lastServerByOrigin[DEFAULT_CLOUD_SERVER] = merged.lastServerByOrigin[LEGACY_CLOUD_SERVER];
      }
      delete merged.lastServerByOrigin[LEGACY_CLOUD_SERVER];
      domainMigrated = true;
    }
    if (Array.isArray(merged.bookmarks)) {
      for (const bm of merged.bookmarks) {
        if (bm && isLegacyCloud(bm.url)) {
          bm.url = DEFAULT_CLOUD_SERVER;
          domainMigrated = true;
        }
      }
    }
    if (domainMigrated) {
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
      } catch {}
    }
    // Remove senhas legadas salvas em texto puro no localStorage (agora usa apenas token HMAC de 30 dias)
    let credsScrubbed = false;
    if (merged.credentialsByServer && Object.keys(merged.credentialsByServer).length > 0) {
      merged.credentialsByServer = {};
      credsScrubbed = true;
    }
    // Força sempre o servidor padrão (endereço oculto e unificado para todos os usuários)
    const defaultOrigin = getDefaultServerOrigin();
    if (merged.serverUrl !== defaultOrigin || credsScrubbed) {
      merged.serverUrl = defaultOrigin;
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
      } catch {}
    }
    return merged;
  } catch {
    return { ...DEFAULT_PREFS, bookmarks: [], sessionsByServer: {}, credentialsByServer: {} };
  }
}

const MOD_PERMISSION_LABELS = [
  ['manageChannels', 'Criar e gerenciar categorias e salas'],
  ['moveUsers', 'Mover pessoas entre salas'],
  ['serverMute', 'Mutar pessoas para todos'],
  ['banUsers', 'Banimentos (kickar e banir/desbanir)'],
  ['deleteMessages', 'Excluir mensagens do chat / lobby']
];

function canModerateTarget(actorRole, targetRole) {
  if (actorRole === 'admin') return true;
  if (actorRole && actorRole !== 'user') return targetRole === 'user';
  return false;
}

function hasPerm(permKey) {
  if (state.role === 'admin') return true;
  if (state.role && state.role !== 'user') return Boolean(state.permissions?.[permKey]);
  return false;
}

function createRoleBadgeEl(role, roleName = '', roleColor = '') {
  if (!role || role === 'user') return null;
  if (role === 'admin') {
    const tag = document.createElement('span');
    tag.className = 'admin-badge';
    tag.textContent = 'ADMIN';
    return tag;
  }
  const tag = document.createElement('span');
  tag.className = 'custom-role-badge';
  const label = role === 'mod' && (!roleName || roleName === 'Moderador') ? 'MOD' : roleName || 'MOD';
  tag.textContent = label;
  const color = /^#[0-9a-fA-F]{6}$/.test(roleColor || '') ? roleColor : '#38bdf8';
  tag.style.color = color;
  tag.style.borderColor = `${color}66`;
  tag.style.background = `${color}22`;
  return tag;
}

function formatFileSize(bytes) {
  const num = Number(bytes) || 0;
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(num / 1024))} KB`;
}

function normalizeServerOrigin(rawInput) {
  let value = (rawInput || '').trim();
  if (!value) {
    if (!IS_TAURI && /^https?:$/i.test(window.location.protocol)) {
      return window.location.origin;
    }
    return DEFAULT_CLOUD_SERVER;
  }
  value = value.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(value) && !/^wss?:\/\//i.test(value)) {
    const isLocal = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/i.test(value);
    value = `${isLocal ? 'http://' : 'https://'}${value}`;
  }
  const parsed = new URL(value);
  const httpProto =
    parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol;
  return `${httpProto}//${parsed.host}`;
}

function buildWsUrlFromOrigin(origin) {
  const parsed = new URL(origin);
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${parsed.host}/ws`;
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function formatKeyCode(code, key) {
  if (code === 'Space') return 'Espaço';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `Num${code.slice(6)}`;
  return key && key.length === 1 ? key.toUpperCase() : code;
}

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight'
]);

function buildShortcutFromEvent(e) {
  if (MODIFIER_CODES.has(e.code)) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  const code = [...mods, e.code].join('+');
  const label = [...mods, formatKeyCode(e.code, e.key)].join('+');
  return { code, label };
}

function matchesShortcutEvent(e, shortcutCode) {
  if (!shortcutCode) return false;
  const parts = shortcutCode.split('+');
  const keyCode = parts[parts.length - 1];
  const wantsCtrl = parts.includes('Ctrl');
  const wantsAlt = parts.includes('Alt');
  const wantsShift = parts.includes('Shift');
  return (
    e.code === keyCode &&
    Boolean(e.ctrlKey) === wantsCtrl &&
    Boolean(e.altKey) === wantsAlt &&
    Boolean(e.shiftKey) === wantsShift &&
    !e.metaKey
  );
}

const MOUSE_BUTTON_MAP = {
  1: { code: 'Mouse3', label: 'Mouse 3' },
  3: { code: 'Mouse4', label: 'Mouse 4' },
  4: { code: 'Mouse5', label: 'Mouse 5' }
};

function buildMouseShortcutFromEvent(e) {
  const mapped = MOUSE_BUTTON_MAP[e.button];
  if (!mapped) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  return {
    code: [...mods, mapped.code].join('+'),
    label: [...mods, mapped.label].join('+')
  };
}

function matchesMouseShortcutEvent(e, shortcutCode) {
  if (!shortcutCode) return false;
  const mapped = MOUSE_BUTTON_MAP[e.button];
  if (!mapped) return false;
  const parts = shortcutCode.split('+');
  const keyCode = parts[parts.length - 1];
  if (keyCode !== mapped.code) return false;
  const wantsCtrl = parts.includes('Ctrl');
  const wantsAlt = parts.includes('Alt');
  const wantsShift = parts.includes('Shift');
  if (wantsCtrl && !e.ctrlKey) return false;
  if (wantsAlt && !e.altKey) return false;
  if (wantsShift && !e.shiftKey) return false;
  return true;
}

function isSafeForGlobalShortcut(shortcutCode) {
  if (!shortcutCode) return false;
  const parts = shortcutCode.split('+');
  const key = parts[parts.length - 1];
  if (parts.includes('Ctrl') || parts.includes('Alt')) return true;
  return /^(Mouse[345]|F([1-9]|1\d|2[0-4])|Numpad.+|Insert|Pause|ScrollLock|Home|End|PageUp|PageDown)$/.test(key);
}

// Elementos DOM
const el = {
  serverName: document.getElementById('server-name'),
  groupBarIcon: document.getElementById('group-bar-icon'),
  groupBarDesc: document.getElementById('group-bar-desc'),
  btnCopyServerInvite: document.getElementById('btn-copy-server-invite'),
  groupModPill: document.getElementById('group-mod-pill'),
  btnGroupAdmin: document.getElementById('btn-group-admin'),
  btnGroupRename: document.getElementById('btn-group-rename'),
  btnGroupDelete: document.getElementById('btn-group-delete'),
  connectionPill: document.getElementById('connection-pill'),
  connectionText: document.getElementById('connection-text'),
  voicePingBadge: document.getElementById('voice-ping-badge'),
  telemetryFooter: document.getElementById('telemetry-footer'),
  telemetryCpu: document.getElementById('telemetry-cpu'),
  telemetryRam: document.getElementById('telemetry-ram'),
  onlineCount: document.getElementById('online-count'),
  btnResetAudio: document.getElementById('btn-reset-audio'),
  btnTopUpdate: document.getElementById('btn-top-update'),
  btnAdmin: document.getElementById('btn-admin'),
  btnAccount: document.getElementById('btn-account'),
  accountAvatar: document.getElementById('account-avatar'),
  accountLabel: document.getElementById('account-label'),

  audioBanner: document.getElementById('audio-banner'),
  audioBannerText: document.getElementById('audio-banner-text'),
  btnRetryMic: document.getElementById('btn-retry-mic'),

  serverRailList: document.getElementById('server-rail-list'),
  btnAddServer: document.getElementById('btn-add-server'),
  channelTree: document.getElementById('channel-tree'),
  activeVoiceBar: document.getElementById('active-voice-bar'),
  btnJumpVoiceServer: document.getElementById('btn-jump-voice-server'),
  activeVoiceLabel: document.getElementById('active-voice-label'),
  btnLeaveVoice: document.getElementById('btn-leave-voice'),
  btnNewCategory: document.getElementById('btn-new-category'),
  btnNewChannel: document.getElementById('btn-new-channel'),

  selfSpeakingDot: document.getElementById('self-speaking-dot'),
  selfNickname: document.getElementById('self-nickname'),
  btnEditNickDock: document.getElementById('btn-edit-nick-dock'),
  voiceModeLabel: document.getElementById('voice-mode-label'),
  dockMicFill: document.getElementById('dock-mic-fill'),
  sliderMasterVol: document.getElementById('slider-master-vol'),
  masterVolLabel: document.getElementById('master-vol-label'),

  btnMute: document.getElementById('btn-mute'),
  iconMicOn: document.getElementById('icon-mic-on'),
  iconMicOff: document.getElementById('icon-mic-off'),
  btnDeafen: document.getElementById('btn-deafen'),
  iconHeadsetOn: document.getElementById('icon-headset-on'),
  iconHeadsetOff: document.getElementById('icon-headset-off'),
  btnScreenShare: document.getElementById('btn-screen-share'),
  btnScreenShareLabel: document.getElementById('btn-screen-share-label'),
  btnSettings: document.getElementById('btn-settings'),
  btnDisconnect: document.getElementById('btn-disconnect'),

  liveStreamsBar: document.getElementById('live-streams-bar'),
  screenStage: document.getElementById('screen-stage'),
  screenStageTitle: document.getElementById('screen-stage-title'),
  screenStageMeta: document.getElementById('screen-stage-meta'),
  screenStageViewers: document.getElementById('screen-stage-viewers'),
  screenVolWrap: document.getElementById('screen-vol-wrap'),
  sliderScreenVol: document.getElementById('slider-screen-vol'),
  btnScreenQuality: document.getElementById('btn-screen-quality'),
  btnScreenFullscreen: document.getElementById('btn-screen-fullscreen'),
  btnScreenClose: document.getElementById('btn-screen-close'),
  screenVideo: document.getElementById('screen-video'),

  modalScreenShare: document.getElementById('modal-screen-share'),
  screenShareModalTitle: document.getElementById('screen-share-modal-title'),
  screenNativeBadge: document.getElementById('screen-native-badge'),
  nativePickerSection: document.getElementById('native-picker-section'),
  screenSourcesGrid: document.getElementById('screen-sources-grid'),
  btnRefreshSources: document.getElementById('btn-refresh-sources'),
  screenWebHint: document.getElementById('screen-web-hint'),
  formScreenShare: document.getElementById('form-screen-share'),
  screenAudioField: document.getElementById('screen-audio-field'),
  screenAudioLabel: document.getElementById('screen-audio-label'),
  checkScreenAudio: document.getElementById('check-screen-audio'),
  screenAntiEchoField: document.getElementById('screen-anti-echo-field'),
  checkScreenAntiEcho: document.getElementById('check-screen-anti-echo'),
  screenQualityHint: document.getElementById('screen-quality-hint'),
  btnFallbackBrowserPicker: document.getElementById('btn-fallback-browser-picker'),
  btnStartScreenSubmit: document.getElementById('btn-start-screen-submit'),

  activeChannelName: document.getElementById('active-channel-name'),
  activeChannelDesc: document.getElementById('active-channel-desc'),
  activeChannelPeers: document.getElementById('active-channel-peers'),
  chatPanel: document.querySelector('.chat-panel'),
  chatMessages: document.getElementById('chat-messages'),
  mediaUploadStatus: document.getElementById('media-upload-status'),
  inputMediaFile: document.getElementById('input-media-file'),
  btnAttachMedia: document.getElementById('btn-attach-media'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  btnChatSend: document.getElementById('btn-chat-send'),

  modalConnect: document.getElementById('modal-connect'),
  authTabsBar: document.getElementById('auth-tabs-bar'),
  formConnect: document.getElementById('form-connect'),
  savedSessionBox: document.getElementById('saved-session-box'),
  savedSessionUser: document.getElementById('saved-session-user'),
  savedSessionServer: document.getElementById('saved-session-server'),
  btnQuickConnect: document.getElementById('btn-quick-connect'),
  btnForgetSession: document.getElementById('btn-forget-session'),
  labelUsername: document.getElementById('label-username'),
  hintUsername: document.getElementById('hint-username'),
  inputUsername: document.getElementById('input-username'),
  registerIdentityFields: document.getElementById('register-identity-fields'),
  inputRegisterNickname: document.getElementById('input-register-nickname'),
  inputRegisterEmail: document.getElementById('input-register-email'),
  inputPassword: document.getElementById('input-password'),
  registerPasswordExtras: document.getElementById('register-password-extras'),
  passwordStrengthBox: document.getElementById('password-strength-box'),
  passStrengthLabel: document.getElementById('pass-strength-label'),
  passStrengthFill: document.getElementById('pass-strength-fill'),
  inputPasswordConfirm: document.getElementById('input-password-confirm'),
  passwordConfirmHint: document.getElementById('password-confirm-hint'),
  registerExtraFields: document.getElementById('register-extra-fields'),
  inputRegisterAdminToken: document.getElementById('input-register-admin-token'),
  inviteCodeField: document.getElementById('invite-code-field'),
  inputInviteCode: document.getElementById('input-invite-code'),
  authError: document.getElementById('auth-error'),
  btnAuthSubmit: document.getElementById('btn-auth-submit'),
  registerVerifyPanel: document.getElementById('register-verify-panel'),
  verifyEmailDisplay: document.getElementById('verify-email-display'),
  formVerifyEmail: document.getElementById('form-verify-email'),
  inputVerifyCode: document.getElementById('input-verify-code'),
  verifyError: document.getElementById('verify-error'),
  btnVerifySubmit: document.getElementById('btn-verify-submit'),
  btnVerifyBack: document.getElementById('btn-verify-back'),
  btnResendCode: document.getElementById('btn-resend-code'),
  serverUrlToggleRow: document.getElementById('server-url-toggle-row'),
  btnToggleServerUrl: document.getElementById('btn-toggle-server-url'),
  serverUrlGroup: document.getElementById('server-url-group'),
  inputServerUrl: document.getElementById('input-server-url'),
  btnSaveBookmark: document.getElementById('btn-save-bookmark'),
  bookmarksSection: document.getElementById('bookmarks-section'),
  bookmarksList: document.getElementById('bookmarks-list'),
  checkRememberLogin: document.getElementById('check-remember-login'),
  checkEnableMic: document.getElementById('check-enable-mic'),
  pttHintText: document.getElementById('ptt-hint-text'),

  modalNewChannel: document.getElementById('modal-new-channel'),
  newChannelModalTitle: document.getElementById('new-channel-modal-title'),
  formNewChannel: document.getElementById('form-new-channel'),
  inputChannelName: document.getElementById('input-channel-name'),
  channelCategoryField: document.getElementById('channel-category-field'),
  selectChannelCategory: document.getElementById('select-channel-category'),
  inputChannelDesc: document.getElementById('input-channel-desc'),
  inputChannelPass: document.getElementById('input-channel-pass'),
  channelPermanentField: document.getElementById('channel-permanent-field'),
  checkChannelPermanent: document.getElementById('check-channel-permanent'),
  channelMutedField: document.getElementById('channel-muted-field'),
  checkChannelMuted: document.getElementById('check-channel-muted'),
  newChannelHint: document.getElementById('new-channel-hint'),

  modalEditChannel: document.getElementById('modal-edit-channel'),
  formEditChannel: document.getElementById('form-edit-channel'),
  editChannelName: document.getElementById('edit-channel-name'),
  editChannelCategoryField: document.getElementById('edit-channel-category-field'),
  editChannelCategory: document.getElementById('edit-channel-category'),
  editChannelDesc: document.getElementById('edit-channel-desc'),
  editChannelPass: document.getElementById('edit-channel-pass'),
  editChannelClearPassField: document.getElementById('edit-channel-clear-pass-field'),
  checkEditChannelClearPass: document.getElementById('check-edit-channel-clear-pass'),
  checkEditChannelMuted: document.getElementById('check-edit-channel-muted'),

  modalNewCategory: document.getElementById('modal-new-category'),
  formNewCategory: document.getElementById('form-new-category'),
  inputCategoryName: document.getElementById('input-category-name'),
  inputCategoryDesc: document.getElementById('input-category-desc'),

  modalServers: document.getElementById('modal-servers'),
  formCreateServer: document.getElementById('form-create-server'),
  inputNewServerName: document.getElementById('input-new-server-name'),
  formJoinServer: document.getElementById('form-join-server'),
  inputServerInviteCode: document.getElementById('input-server-invite-code'),

  modalRenameServer: document.getElementById('modal-rename-server'),
  formRenameServer: document.getElementById('form-rename-server'),
  inputRenameServerName: document.getElementById('input-rename-server-name'),

  modalInviteExpired: document.getElementById('modal-invite-expired'),
  inviteExpiredMessage: document.getElementById('invite-expired-message'),

  modalSessionConflict: document.getElementById('modal-session-conflict'),
  sessionConflictMessage: document.getElementById('session-conflict-message'),
  sessionConflictVoiceNote: document.getElementById('session-conflict-voice-note'),
  btnConflictUseHere: document.getElementById('btn-conflict-use-here'),
  btnConflictKeepOther: document.getElementById('btn-conflict-keep-other'),
  btnConflictSwitchAccount: document.getElementById('btn-conflict-switch-account'),

  modalSessionClosed: document.getElementById('modal-session-closed'),
  sessionClosedTitle: document.getElementById('session-closed-title'),
  sessionClosedMessage: document.getElementById('session-closed-message'),
  sessionClosedHint: document.getElementById('session-closed-hint'),
  btnSessionClosedLogin: document.getElementById('btn-session-closed-login'),
  btnSessionClosedExit: document.getElementById('btn-session-closed-exit'),

  modalAfkMoved: document.getElementById('modal-afk-moved'),
  afkMovedMessage: document.getElementById('afk-moved-message'),

  modalAfkReserved: document.getElementById('modal-afk-reserved'),
  btnGoAfkSettings: document.getElementById('btn-go-afk-settings'),

  modalMediaViewer: document.getElementById('modal-media-viewer'),
  mediaViewerImg: document.getElementById('media-viewer-img'),
  mediaViewerCaption: document.getElementById('media-viewer-caption'),

  modalPassword: document.getElementById('modal-password'),
  passwordModalTitle: document.getElementById('password-modal-title'),
  formPassword: document.getElementById('form-password'),
  inputJoinPassword: document.getElementById('input-join-password'),
  passwordError: document.getElementById('password-error'),

  modalSettings: document.getElementById('modal-settings'),
  selectInputDevice: document.getElementById('select-input-device'),
  selectOutputDevice: document.getElementById('select-output-device'),
  vadControls: document.getElementById('vad-controls'),
  pttControls: document.getElementById('ptt-controls'),
  sliderVad: document.getElementById('slider-vad'),
  vadValueLabel: document.getElementById('vad-value-label'),
  settingsMicFill: document.getElementById('settings-mic-fill'),
  settingsVadMarker: document.getElementById('settings-vad-marker'),
  btnBindPtt: document.getElementById('btn-bind-ptt'),
  btnClearPtt: document.getElementById('btn-clear-ptt'),
  btnBindMute: document.getElementById('btn-bind-mute'),
  btnClearMute: document.getElementById('btn-clear-mute'),
  btnBindDeafen: document.getElementById('btn-bind-deafen'),
  btnClearDeafen: document.getElementById('btn-clear-deafen'),
  shortcutsHintText: document.getElementById('shortcuts-hint-text'),
  aiStatusBadge: document.getElementById('ai-status-badge'),
  aiNoiseControls: document.getElementById('ai-noise-controls'),
  checkKeyboardGuard: document.getElementById('check-keyboard-guard'),
  sliderAiStrictness: document.getElementById('slider-ai-strictness'),
  aiStrictnessLabel: document.getElementById('ai-strictness-label'),
  aiVadProbLabel: document.getElementById('ai-vad-prob-label'),
  aiVadProbFill: document.getElementById('ai-vad-prob-fill'),
  checkEcho: document.getElementById('check-echo'),
  checkAgc: document.getElementById('check-agc'),
  voiceNotifControls: document.getElementById('voice-notif-controls'),
  selectTtsVoice: document.getElementById('select-tts-voice'),
  checkAnnounceNick: document.getElementById('check-announce-nick'),
  btnTestTts: document.getElementById('btn-test-tts'),
  sliderTtsVol: document.getElementById('slider-tts-vol'),
  ttsVolLabel: document.getElementById('tts-vol-label'),
  cueNotifControls: document.getElementById('cue-notif-controls'),
  sliderCueVol: document.getElementById('slider-cue-vol'),
  cueVolLabel: document.getElementById('cue-vol-label'),
  btnTestMuteCue: document.getElementById('btn-test-mute-cue'),
  btnTestDeafenCue: document.getElementById('btn-test-deafen-cue'),
  btnMicTest: document.getElementById('btn-mic-test'),
  btnRefreshDevices: document.getElementById('btn-refresh-devices'),
  settingsTabAudio: document.getElementById('settings-tab-audio'),
  settingsTabTelemetry: document.getElementById('settings-tab-telemetry'),
  checkTelemetryEnabled: document.getElementById('check-telemetry-enabled'),
  telemetrySubOptions: document.getElementById('telemetry-sub-options'),
  checkTelemetryVoice: document.getElementById('check-telemetry-voice'),
  checkTelemetryCpu: document.getElementById('check-telemetry-cpu'),
  checkTelemetryRam: document.getElementById('check-telemetry-ram'),

  modalAdmin: document.getElementById('modal-admin'),
  formAdmin: document.getElementById('form-admin'),
  inputAdminToken: document.getElementById('input-admin-token'),
  adminError: document.getElementById('admin-error'),

  modalProfile: document.getElementById('modal-profile'),
  profileAvatar: document.getElementById('profile-avatar'),
  profileUsername: document.getElementById('profile-username'),
  profileTag: document.getElementById('profile-tag'),
  btnCopyProfileTag: document.getElementById('btn-copy-profile-tag'),
  profileLoginHandle: document.getElementById('profile-login-handle'),
  profileEmailInfo: document.getElementById('profile-email-info'),
  profileRoleBadge: document.getElementById('profile-role-badge'),
  profileCreatedAt: document.getElementById('profile-created-at'),
  profileServer: document.getElementById('profile-server'),
  profileChannel: document.getElementById('profile-channel'),
  formChangeNickname: document.getElementById('form-change-nickname'),
  inputNewNickname: document.getElementById('input-new-nickname'),
  changeNickError: document.getElementById('change-nick-error'),
  btnResetNickname: document.getElementById('btn-reset-nickname'),
  formChangePassword: document.getElementById('form-change-password'),
  inputCurrentPass: document.getElementById('input-current-pass'),
  inputNewPass: document.getElementById('input-new-pass'),
  inputNewPassConfirm: document.getElementById('input-new-pass-confirm'),
  changePassError: document.getElementById('change-pass-error'),
  btnCheckUpdates: document.getElementById('btn-check-updates'),
  btnLogout: document.getElementById('btn-logout'),

  modalBans: document.getElementById('modal-bans'),
  adminPanelTitle: document.getElementById('admin-panel-title'),
  dbStorageBadge: document.getElementById('db-storage-badge'),
  adminTabsBar: document.getElementById('admin-tabs-bar'),
  btnAdminTabAccounts: document.getElementById('btn-admin-tab-accounts'),
  btnAdminTabRoles: document.getElementById('btn-admin-tab-roles'),
  btnAdminTabSettings: document.getElementById('btn-admin-tab-settings'),
  btnAdminTabServers: document.getElementById('btn-admin-tab-servers'),
  adminTabAccounts: document.getElementById('admin-tab-accounts'),
  adminTabRoles: document.getElementById('admin-tab-roles'),
  adminTabSettings: document.getElementById('admin-tab-settings'),
  adminTabBans: document.getElementById('admin-tab-bans'),
  adminTabServers: document.getElementById('admin-tab-servers'),
  formServerProfile: document.getElementById('form-server-profile'),
  srvEditPreviewIcon: document.getElementById('srv-edit-preview-icon'),
  srvEditPreviewName: document.getElementById('srv-edit-preview-name'),
  srvEditPreviewDesc: document.getElementById('srv-edit-preview-desc'),
  inputSrvEditName: document.getElementById('input-srv-edit-name'),
  inputSrvEditIcon: document.getElementById('input-srv-edit-icon'),
  srvThemeColors: document.getElementById('srv-theme-colors'),
  inputSrvEditDesc: document.getElementById('input-srv-edit-desc'),
  inputSrvEditWelcome: document.getElementById('input-srv-edit-welcome'),
  inputSrvEditMaxUsers: document.getElementById('input-srv-edit-max-users'),
  formServerAfkSettings: document.getElementById('form-server-afk-settings'),
  checkServerAfkEnabled: document.getElementById('check-server-afk-enabled'),
  serverAfkMinutesField: document.getElementById('server-afk-minutes-field'),
  inputServerAfkMinutes: document.getElementById('input-server-afk-minutes'),
  formCreateRole: document.getElementById('form-create-role'),
  inputNewRoleName: document.getElementById('input-new-role-name'),
  newRoleColors: document.getElementById('new-role-colors'),
  rolesList: document.getElementById('roles-list'),
  inputServerDbSearch: document.getElementById('input-server-db-search'),
  allServersList: document.getElementById('all-servers-list'),
  adminServerInviteBox: document.getElementById('admin-server-invite-box'),
  adminServerInviteUrl: document.getElementById('admin-server-invite-url'),
  btnAdminCopyInvite: document.getElementById('btn-admin-copy-invite'),
  btnAdminRegenInvite: document.getElementById('btn-admin-regen-invite'),
  formAdminCreateAccount: document.getElementById('form-admin-create-account'),
  adminNewUsername: document.getElementById('admin-new-username'),
  adminNewPassword: document.getElementById('admin-new-password'),
  adminNewRole: document.getElementById('admin-new-role'),
  inputAccountSearch: document.getElementById('input-account-search'),
  accountsList: document.getElementById('accounts-list'),
  bansList: document.getElementById('bans-list'),
  contextMenu: document.getElementById('context-menu'),
  userMiniProfile: document.getElementById('user-mini-profile'),

  toast: document.getElementById('toast')
};

const prefs = loadPrefs();
let INITIAL_CHANNEL_ID = new URLSearchParams(window.location.search).get('canal') || null;
let INITIAL_INVITE_CODE =
  new URLSearchParams(window.location.search).get('convite') ||
  new URLSearchParams(window.location.search).get('invite') ||
  null;

const state = {
  ws: null,
  connected: false,
  intentionalDisconnect: false,
  autoLoginInProgress: false,
  enteringSession: false,
  startingScreenShare: false,
  rememberLogin: true,
  sessionConflictActive: false,
  sessionClosedOverlayActive: false,
  pendingHelloPayload: null,
  nextHelloForceTakeover: false,
  pendingEnableMic: false,
  reconnectTimer: null,
  pingTimer: null,
  keepaliveWorker: null,
  releaseTabLock: null,
  sessionAdminToken: '',
  authMode: 'login', // 'login' | 'register'
  authToken: '',
  username: '',
  nickname: '',
  userTag: '',
  userEmail: '',
  serverAuthCaps: { emailVerification: false, requireEmail: true, strongPasswords: true },
  pendingRegistration: null,
  resendTimer: null,
  resendCooldownSec: 0,
  miniProfileUserId: null,
  isStorePackage: false,
  createdAt: null,
  storageType: 'json',
  serverOrigin: '',
  activeServerId: 'main',
  activeServer: null,
  servers: [],
  isGlobalAdmin: false,
  adminModalMode: 'group', // 'app' | 'group'
  renamingServerId: null,
  userId: null,
  role: 'user',
  roleName: 'Usuário',
  roleColor: '',
  permissions: {},
  serverRoles: [],
  newRoleColor: '#a855f7',
  editServerThemeColor: '',
  currentChannelId: null,
  voiceServerId: null,
  voiceServerName: '',
  voiceChannelName: '',
  serverState: { channels: [], totalUsers: 0 },
  collapsedCategories: new Set(),
  renamingCategoryId: null,
  editingChannelId: null,
  draggingUser: null,
  screenStream: null,
  screenSharing: false,
  screenResolution: '720p',
  screenFps: 30,
  screenHasAudio: true,
  screenAudioLabel: '',
  screenAntiEchoTimer: null,
  browserScreenAudioCtx: null,
  browserRawAudioTrack: null,
  screenWatchers: new Set(),
  watchingStreamerId: null,
  watchingStream: null,
  screenModalEditMode: false,
  nativeCaptureActive: false,
  nativeCaptureAudioCtx: null,
  nativeCaptureCanvas: null,
  nativeSources: [],
  nativeSourceTab: 'window', // 'window' | 'monitor'
  selectedNativeSource: null,
  draggingChannel: null,
  accounts: [],
  accountSearch: '',
  allServers: [],
  serverDbSearch: '',
  resetPasswordTarget: null,
  editingPermsTarget: null,
  uploadingMedia: false,
  bans: [],
  pendingPasswordChannel: null,
  bindingTarget: null, // null | 'ptt' | 'mute' | 'deafen'
  suppressMouseUntil: 0,
  globalShortcutsActive: { ptt: false, mute: false, deafen: false },
  toastTimer: null
};

const audio = new AudioEngine({
  onSpeakingChange(isSpeaking) {
    el.selfSpeakingDot.classList.toggle('speaking', isSpeaking);
    updateUserSpeakingDot(state.userId, isSpeaking);
    sendWs({ type: 'user-state', speaking: isSpeaking });
  },
  onLevelChange(percent, aiVadPercent = 0) {
    el.dockMicFill.style.width = `${percent}%`;
    if (!el.modalSettings.classList.contains('hidden')) {
      el.settingsMicFill.style.width = `${percent}%`;
      el.aiVadProbFill.style.width = `${aiVadPercent}%`;
      el.aiVadProbLabel.textContent = `${aiVadPercent}%`;
    }
  },
  onAiStatusChange(ready, error) {
    if (ready) {
      el.aiStatusBadge.textContent = 'IA RNNoise ativa';
      el.aiStatusBadge.classList.add('ai-status-ok');
    } else {
      el.aiStatusBadge.textContent = error ? 'IA indisponível' : 'IA inativa';
      el.aiStatusBadge.classList.remove('ai-status-ok');
    }
  },
  onAudioInterrupted(interrupted) {
    if (interrupted && state.connected) {
      el.audioBannerText.textContent = 'Áudio pausado pelo sistema (ex: outro app reproduziu som). Clique para retomar.';
      el.btnRetryMic.textContent = 'Retomar áudio';
      el.audioBanner.classList.remove('hidden');
    } else if (!interrupted && audio.micAvailable) {
      el.btnRetryMic.textContent = 'Ativar microfone';
      el.audioBanner.classList.add('hidden');
    }
  },
  onMicNeedsRecovery() {
    if (!state.connected) return;
    setTimeout(() => {
      if (state.connected && audio.micWanted && !audio.micAvailable) {
        audio.rebuildAudioContext().catch(() => {});
      }
    }, 600);
  },
  async onAudioRebuilt() {
    updateVoiceModeLabel();
    syncVoiceButtons();
    await rtc.attachLocalStreamToExistingPeers();
  }
});

const rtc = new RtcManager({
  getLocalStream: () => audio.getOutboundStream(),
  sendSignal: (targetId, data) => sendWs({ type: 'signal', targetId, data }),
  onRemoteStream: (peerId, stream) => {
    const user = findUserById(peerId);
    if (user && prefs.volumesByNick[user.nickname] !== undefined) {
      audio.setPeerVolume(peerId, prefs.volumesByNick[user.nickname]);
    }
    audio.attachRemoteStream(peerId, stream);
  },
  onRemoteScreenStream: (peerId, stream) => {
    if (state.watchingStreamerId !== peerId) return;
    state.watchingStream = stream;
    renderScreenStage();
  },
  onRemoteScreenEnded: (peerId) => {
    if (state.watchingStreamerId === peerId) {
      stopWatchingScreen({ notifyServer: false, silent: true });
    }
  },
  onPeerRemoved: (peerId) => {
    audio.detachRemoteStream(peerId);
    if (state.screenWatchers.has(peerId)) {
      state.screenWatchers.delete(peerId);
      renderScreenStage();
    }
    if (state.watchingStreamerId === peerId) {
      stopWatchingScreen({ notifyServer: false, silent: true });
    }
    updateVoicePingSummary();
  },
  onPeerStateChange: (peerId, connState) => {
    const dot = document.querySelector(`[data-rtc-dot="${peerId}"]`);
    if (dot) {
      dot.className = `rtc-dot ${connState === 'connected' ? 'connected' : connState === 'failed' ? 'failed' : ''}`;
      dot.title = `WebRTC: ${connState}`;
    }
  },
  onPeerStats: (peerId, stats) => {
    const chip = document.querySelector(`[data-rtc-rtt="${peerId}"]`);
    if (chip && stats) {
      applyRttChip(chip, stats);
    }
    updateVoicePingSummary();
  }
});

function applyRttChip(chip, stats) {
  const { rttMs, relayed } = stats;
  chip.textContent = `${rttMs} ms`;
  chip.className = `peer-rtt-chip${rttMs > 140 ? ' high' : rttMs > 65 ? ' warn' : ''}`;
  chip.classList.remove('hidden');
  chip.title = relayed
    ? `Voz via TURN relay: ${rttMs} ms`
    : `Voz P2P direta: ${rttMs} ms`;
}

function setTelemetrySeverity(node, severity) {
  if (!node) return;
  node.classList.remove('good', 'warn', 'high');
  if (severity) node.classList.add(severity);
}

function updateVoicePingSummary() {
  if (!el.voicePingBadge) return;
  const avg = rtc.getAverageVoiceRtt();
  if (avg === null) {
    el.voicePingBadge.textContent = 'Voz: -- ms';
    setTelemetrySeverity(el.voicePingBadge, '');
  } else {
    el.voicePingBadge.textContent = `Voz: ${avg} ms`;
    setTelemetrySeverity(el.voicePingBadge, avg > 140 ? 'high' : avg > 65 ? 'warn' : 'good');
  }
  syncTelemetryVisibility();
}

let telemetryPollTimer = null;

function syncTelemetryVisibility() {
  const anyItem =
    prefs.telemetryShowVoicePing || prefs.telemetryShowCpu || prefs.telemetryShowRam;
  const showFooter = Boolean(prefs.telemetryEnabled && anyItem);
  el.telemetryFooter?.classList.toggle('hidden', !showFooter);
  el.voicePingBadge?.classList.toggle('hidden', !prefs.telemetryShowVoicePing);
  el.telemetryCpu?.classList.toggle('hidden', !prefs.telemetryShowCpu);
  el.telemetryRam?.classList.toggle('hidden', !prefs.telemetryShowRam);

  if (el.telemetrySubOptions) {
    el.telemetrySubOptions.style.opacity = prefs.telemetryEnabled ? '1' : '0.45';
    el.telemetrySubOptions.style.pointerEvents = prefs.telemetryEnabled ? 'auto' : 'none';
  }

  const needsSystemPoll = showFooter && (prefs.telemetryShowCpu || prefs.telemetryShowRam);
  if (needsSystemPoll && !telemetryPollTimer) {
    pollSystemTelemetry();
    setTimeout(() => {
      if (telemetryPollTimer) pollSystemTelemetry();
    }, 550);
    telemetryPollTimer = setInterval(pollSystemTelemetry, 1500);
  } else if (!needsSystemPoll && telemetryPollTimer) {
    clearInterval(telemetryPollTimer);
    telemetryPollTimer = null;
  }
}

async function pollSystemTelemetry() {
  const tauriCore = window.__TAURI__?.core;
  if (tauriCore?.invoke) {
    try {
      const stats = await tauriCore.invoke('get_system_telemetry');
      if (stats) {
        const isSystem = prefs.telemetryScope === 'system';
        if (el.telemetryCpu) {
          const rawCpu = isSystem ? Number(stats.sys_cpu_percent) : Number(stats.app_cpu_percent);
          const cpu = Number.isFinite(rawCpu) ? rawCpu : 0;
          el.telemetryCpu.textContent = isSystem
            ? `CPU PC: ${Math.round(cpu)}%`
            : `CPU: ${cpu.toFixed(1)}%`;
          el.telemetryCpu.title = isSystem
            ? 'Uso total de CPU do Windows'
            : `Uso de CPU do Ricardinho Speak (${stats.app_process_count || 1} processos)`;
          setTelemetrySeverity(
            el.telemetryCpu,
            isSystem
              ? cpu >= 85
                ? 'high'
                : cpu >= 60
                  ? 'warn'
                  : ''
              : cpu >= 20
                ? 'high'
                : cpu >= 10
                  ? 'warn'
                  : ''
          );
        }
        if (el.telemetryRam) {
          if (isSystem) {
            const pct = Number(stats.sys_ram_percent) || 0;
            const usedGb = (Number(stats.sys_ram_used_gb) || 0).toFixed(2);
            const totalGb = (Number(stats.sys_ram_total_gb) || 0).toFixed(0);
            el.telemetryRam.textContent = `RAM PC: ${pct}% (${usedGb}/${totalGb} GB)`;
            el.telemetryRam.title = 'Uso total de memória RAM do Windows';
            setTelemetrySeverity(el.telemetryRam, pct >= 88 ? 'high' : pct >= 75 ? 'warn' : '');
          } else {
            const mb = Number(stats.app_ram_mb) || 0;
            el.telemetryRam.textContent = `RAM: ${mb.toFixed(1)} MB`;
            el.telemetryRam.title = `Memória privada usada pelo Ricardinho Speak (${stats.app_process_count || 1} processos)`;
            setTelemetrySeverity(el.telemetryRam, mb >= 500 ? 'high' : mb >= 300 ? 'warn' : '');
          }
        }
      }
      return;
    } catch {}
  }

  // Fallback informativo quando aberto no navegador comum
  if (el.telemetryCpu) {
    el.telemetryCpu.textContent = 'CPU: App Desktop';
    setTelemetrySeverity(el.telemetryCpu, '');
  }
  if (el.telemetryRam) {
    const mem = performance?.memory;
    if (mem && mem.usedJSHeapSize) {
      const mb = Math.round(mem.usedJSHeapSize / (1024 * 1024));
      el.telemetryRam.textContent = `RAM: ${mb} MB (aba)`;
    } else {
      el.telemetryRam.textContent = 'RAM: App Desktop';
    }
    setTelemetrySeverity(el.telemetryRam, '');
  }
}

// Aplicar preferências iniciais no motor de áudio e UI
function applyPrefsToAudioAndUi() {
  audio.setMode(prefs.mode);
  audio.setVadThreshold(prefs.vadThreshold);
  audio.setNoiseProfile(prefs.noiseProfile);
  audio.setKeyboardGuard(prefs.keyboardGuard);
  audio.setAiSensitivity(prefs.aiSensitivity / 100);
  audio.inputDeviceId = prefs.inputDeviceId;
  audio.outputDeviceId = prefs.outputDeviceId;
  audio.echoCancellation = prefs.echoCancellation;
  audio.autoGainControl = prefs.autoGainControl;
  audio.setNotificationConfig({
    mode: prefs.notificationMode,
    announceNicknames: prefs.announceNicknames,
    voiceURI: prefs.ttsVoiceURI,
    volume: prefs.ttsVolume / 100,
    cueVolume: (Number.isFinite(Number(prefs.cueVolume)) ? Number(prefs.cueVolume) : 75) / 100
  });
  audio.setMasterVolume(prefs.masterVolume / 100);

  el.inputUsername.value = prefs.nickname || '';
  const defaultOrigin = getDefaultServerOrigin();
  prefs.serverUrl = defaultOrigin;
  el.inputServerUrl.value = defaultOrigin;
  el.serverUrlToggleRow?.classList.add('hidden');
  el.serverUrlGroup?.classList.add('hidden');
  el.bookmarksSection?.classList.add('hidden');
  el.sliderMasterVol.value = String(prefs.masterVolume);
  el.masterVolLabel.textContent = `${prefs.masterVolume}%`;
  renderBookmarks();
  refreshSavedSessionBanner();
  el.sliderVad.value = String(prefs.vadThreshold);
  el.vadValueLabel.textContent = `${prefs.vadThreshold}%`;
  el.settingsVadMarker.style.left = `${prefs.vadThreshold}%`;
  el.btnBindPtt.textContent = prefs.pttLabel || 'Sem atalho';
  if (el.btnBindMute) el.btnBindMute.textContent = prefs.muteShortcutLabel || 'Sem atalho';
  if (el.btnBindDeafen) el.btnBindDeafen.textContent = prefs.deafenShortcutLabel || 'Sem atalho';
  el.btnMute.title = prefs.muteShortcutLabel
    ? `Ligar / Desligar microfone (${prefs.muteShortcutLabel})`
    : 'Ligar / Desligar microfone';
  el.btnDeafen.title = prefs.deafenShortcutLabel
    ? `Ligar / Desligar áudio (${prefs.deafenShortcutLabel})`
    : 'Ligar / Desligar áudio';
  el.checkKeyboardGuard.checked = prefs.keyboardGuard;
  el.sliderAiStrictness.value = String(prefs.aiSensitivity);
  el.aiStrictnessLabel.textContent = `${prefs.aiSensitivity}%`;
  el.checkEcho.checked = prefs.echoCancellation;
  el.checkAgc.checked = prefs.autoGainControl;
  el.checkAnnounceNick.checked = prefs.announceNicknames;
  el.sliderTtsVol.value = String(prefs.ttsVolume);
  el.ttsVolLabel.textContent = `${prefs.ttsVolume}%`;
  const cueVolPct = Number.isFinite(Number(prefs.cueVolume)) ? Number(prefs.cueVolume) : 75;
  if (el.sliderCueVol) el.sliderCueVol.value = String(cueVolPct);
  if (el.cueVolLabel) el.cueVolLabel.textContent = cueVolPct === 0 ? '0% (Mudo)' : `${cueVolPct}%`;
  if (el.checkTelemetryEnabled) el.checkTelemetryEnabled.checked = Boolean(prefs.telemetryEnabled);
  if (el.checkTelemetryVoice) el.checkTelemetryVoice.checked = Boolean(prefs.telemetryShowVoicePing);
  if (el.checkTelemetryCpu) el.checkTelemetryCpu.checked = Boolean(prefs.telemetryShowCpu);
  if (el.checkTelemetryRam) el.checkTelemetryRam.checked = Boolean(prefs.telemetryShowRam);
  document.querySelectorAll('[data-telemetry-scope]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.telemetryScope === (prefs.telemetryScope || 'app'));
  });
  syncTelemetryVisibility();

  document.querySelectorAll('[data-tx-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.txMode === prefs.mode);
  });
  document.querySelectorAll('[data-noise-profile]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.noiseProfile === prefs.noiseProfile);
  });
  document.querySelectorAll('[data-notif-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.notifMode === prefs.notificationMode);
  });
  el.voiceNotifControls.classList.toggle('hidden', prefs.notificationMode !== 'voice');
  el.cueNotifControls?.classList.toggle('hidden', prefs.notificationMode === 'off');
  el.aiNoiseControls.classList.toggle('hidden', prefs.noiseProfile !== 'ai-gamer');
  el.vadControls.classList.toggle('hidden', prefs.mode !== 'vad');
  el.pttControls.classList.toggle('hidden', prefs.mode !== 'ptt');
  populateTtsVoices();
  updateVoiceModeLabel();
  syncTauriGlobalShortcuts();
}

const NEURAL_VOICE_OPTIONS = [
  { id: 'pt-BR-FranciscaNeural', label: 'Francisca (Feminina Neural — LivePix)' },
  { id: 'pt-BR-AntonioNeural', label: 'Antonio (Masculina Neural — LivePix)' },
  { id: 'pt-BR-ThalitaMultilingualNeural', label: 'Thalita (Feminina Expressiva)' },
  { id: 'pt-BR-FabioNeural', label: 'Fábio (Masculina Grave)' },
  { id: 'pt-BR-BrendaNeural', label: 'Brenda (Feminina Jovem)' },
  { id: 'pt-BR-DonatoNeural', label: 'Donato (Masculina Animada)' },
  { id: 'pt-BR-LeticiaNeural', label: 'Letícia (Feminina Suave)' }
];

function populateTtsVoices() {
  if (!el.selectTtsVoice) return;
  const localVoices = audio.getAvailableTtsVoices();
  el.selectTtsVoice.replaceChildren();

  const neuralGroup = document.createElement('optgroup');
  neuralGroup.label = '✨ Vozes Neurais (Qualidade LivePix)';
  for (const nv of NEURAL_VOICE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = `neural:${nv.id}`;
    opt.textContent = nv.label;
    neuralGroup.appendChild(opt);
  }
  el.selectTtsVoice.appendChild(neuralGroup);

  if (localVoices.length > 0) {
    const localGroup = document.createElement('optgroup');
    localGroup.label = 'Vozes Locais do Windows (Offline)';
    for (const v of localVoices) {
      const opt = document.createElement('option');
      opt.value = v.voiceURI;
      opt.textContent = `${v.name} (${v.lang})`;
      localGroup.appendChild(opt);
    }
    el.selectTtsVoice.appendChild(localGroup);
  }

  el.selectTtsVoice.value = prefs.ttsVoiceURI || 'neural:pt-BR-FranciscaNeural';
}

if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
  window.speechSynthesis.onvoiceschanged = populateTtsVoices;
}

function updateVoiceModeLabel() {
  if (audio.channelAfk) {
    el.voiceModeLabel.textContent = 'Sala AFK (mic e áudio bloqueados)';
  } else if (audio.serverMuted) {
    el.voiceModeLabel.textContent = 'Mutado pelo Admin';
  } else if (audio.channelMuted) {
    el.voiceModeLabel.textContent = 'Sala mutada (mic bloqueado)';
  } else if (audio.deafened) {
    el.voiceModeLabel.textContent = 'Áudio silenciado';
  } else if (audio.muted) {
    el.voiceModeLabel.textContent = 'Microfone mutado';
  } else if (!audio.micAvailable) {
    el.voiceModeLabel.textContent = 'Modo ouvinte';
  } else if (prefs.mode === 'ptt') {
    el.voiceModeLabel.textContent = prefs.pttLabel ? `PTT [${prefs.pttLabel}]` : 'PTT (sem tecla)';
  } else {
    const aiTag = prefs.noiseProfile === 'ai-gamer' ? ' • IA' : '';
    el.voiceModeLabel.textContent = `VAD (${prefs.vadThreshold}%)${aiTag}`;
  }
}

function syncAdminButton() {
  // Botão na Barra Superior 1 é ESTRITAMENTE exclusivo do Administrador Dono do Aplicativo
  const showGlobalAdminBtn = Boolean(state.connected && state.isGlobalAdmin);
  el.btnAdmin.classList.toggle('hidden', !showGlobalAdminBtn);
  el.btnAdmin.classList.toggle('btn-admin-active', showGlobalAdminBtn);
  el.btnAdmin.classList.remove('btn-mod-active');

  if (showGlobalAdminBtn) {
    el.btnAdmin.textContent = 'ADMIN APP';
    el.btnAdmin.title = 'Painel Global do Aplicativo (Banco de Contas + Servidores da Comunidade)';
  }

  if (state.connected && state.username) {
    const displayNick = state.nickname || state.username;
    el.btnAccount.classList.remove('hidden');
    el.accountAvatar.textContent = displayNick.charAt(0).toUpperCase();
    el.accountLabel.textContent = displayNick;
  } else {
    el.btnAccount.classList.add('hidden');
  }

  const canManageChannels = Boolean(state.connected && hasPerm('manageChannels'));
  if (el.btnNewCategory) {
    el.btnNewCategory.classList.toggle('hidden', !canManageChannels);
  }
  if (el.btnNewChannel) {
    el.btnNewChannel.classList.toggle('hidden', !canManageChannels);
  }
}

function updateStorageBadge(storageType) {
  state.storageType = storageType || state.storageType;
  if (!el.dbStorageBadge) return;
  if (state.storageType === 'postgresql') {
    el.dbStorageBadge.textContent = 'PostgreSQL (Nuvem)';
    el.dbStorageBadge.className = 'mono-badge db-badge-pg';
  } else {
    el.dbStorageBadge.textContent = 'Arquivo Local (JSON)';
    el.dbStorageBadge.className = 'mono-badge db-badge-local';
  }
}

function populateProfileModal() {
  const loginName = state.username || 'Usuário';
  const displayNick = state.nickname || loginName;
  const tag = state.userTag || '';
  el.profileAvatar.textContent = displayNick.charAt(0).toUpperCase();
  el.profileUsername.textContent = displayNick;
  if (el.profileTag) {
    el.profileTag.textContent = tag ? `#${tag}` : '';
    el.profileTag.classList.toggle('hidden', !tag);
  }
  if (el.btnCopyProfileTag) {
    el.btnCopyProfileTag.classList.toggle('hidden', !tag);
  }
  const nickDiffers = Boolean(state.username && displayNick.toLowerCase() !== state.username.toLowerCase());
  if (el.profileLoginHandle) {
    el.profileLoginHandle.textContent = `Login de acesso: @${loginName}`;
    el.profileLoginHandle.classList.remove('hidden');
  }
  if (el.profileEmailInfo) {
    if (state.userEmail) {
      el.profileEmailInfo.textContent = `E-mail: ${state.userEmail}`;
      el.profileEmailInfo.classList.remove('hidden');
    } else {
      el.profileEmailInfo.classList.add('hidden');
    }
  }
  if (el.inputNewNickname) {
    el.inputNewNickname.value = displayNick;
  }
  if (el.changeNickError) {
    el.changeNickError.classList.add('hidden');
  }
  if (el.btnResetNickname) {
    el.btnResetNickname.classList.toggle('hidden', !nickDiffers);
  }

  if (state.role === 'admin') {
    el.profileRoleBadge.textContent = 'ADMIN';
    el.profileRoleBadge.className = 'admin-badge';
    el.profileRoleBadge.removeAttribute('style');
  } else if (state.role && state.role !== 'user') {
    el.profileRoleBadge.textContent = state.roleName || 'Moderador';
    el.profileRoleBadge.className = 'custom-role-badge';
    const c = /^#[0-9a-fA-F]{6}$/.test(state.roleColor || '') ? state.roleColor : '#38bdf8';
    el.profileRoleBadge.style.color = c;
    el.profileRoleBadge.style.borderColor = `${c}66`;
    el.profileRoleBadge.style.background = `${c}22`;
  } else {
    el.profileRoleBadge.textContent = 'Usuário Comum';
    el.profileRoleBadge.className = 'mono-badge';
    el.profileRoleBadge.removeAttribute('style');
  }

  if (state.createdAt) {
    const dt = new Date(state.createdAt).toLocaleDateString('pt-BR');
    el.profileCreatedAt.textContent = `Conta criada em ${dt}`;
  } else {
    el.profileCreatedAt.textContent = 'Conta ativa';
  }

  el.profileServer.textContent = 'Ricardinho Speak Cloud';
  const ch = findChannelById(state.currentChannelId);
  el.profileChannel.textContent = ch ? `# ${ch.name}` : '-';
  el.changePassError.classList.add('hidden');
  el.inputCurrentPass.value = '';
  el.inputNewPass.value = '';
  if (el.inputNewPassConfirm) el.inputNewPassConfirm.value = '';
  el.btnCheckUpdates.classList.toggle('hidden', !IS_TAURI || Boolean(state.isStorePackage));
}

const COMMON_WEAK_PASSWORDS = new Set([
  '12345678',
  '123456789',
  'password',
  'password1',
  'senha123',
  'qwerty123',
  'abc12345',
  'admin123',
  'iloveyou',
  '11111111'
]);

function evaluatePasswordStrength(password, username = '') {
  const pwd = typeof password === 'string' ? password : '';
  const rules = {
    len: pwd.length >= 8 && pwd.length <= 64,
    upper: /[A-Z]/.test(pwd),
    lower: /[a-z]/.test(pwd),
    num: /\d/.test(pwd),
    sym: /[^A-Za-z0-9]/.test(pwd)
  };
  const passed = Object.values(rules).filter(Boolean).length;
  const lower = pwd.toLowerCase();
  const user = String(username || '').trim().toLowerCase();
  const containsUser = user.length >= 3 && lower.includes(user);
  const isCommon = COMMON_WEAK_PASSWORDS.has(lower);
  const ok = passed === 5 && !containsUser && !isCommon;

  let level = 'weak';
  let label = 'Fraca';
  if (!pwd) {
    label = 'Digite uma senha forte';
  } else if (ok) {
    level = 'strong';
    label = 'Forte ✓';
  } else if (passed >= 3 && !isCommon && !containsUser) {
    level = 'medium';
    label = 'Média';
  }

  let error = '';
  if (!ok) {
    if (containsUser) error = 'A senha não pode conter o seu nome de usuário.';
    else error = 'Senha fraca: use no mínimo 8 caracteres com letra maiúscula, minúscula, número e símbolo.';
  }
  return { ok, passed, level, label, rules, error };
}

function updatePasswordStrengthUi() {
  if (state.authMode !== 'register') return;
  const pwd = el.inputPassword?.value || '';
  const username = el.inputUsername?.value || '';
  const info = evaluatePasswordStrength(pwd, username);

  if (el.passStrengthLabel) {
    el.passStrengthLabel.textContent = info.label;
    el.passStrengthLabel.className = `pass-strength-label${pwd ? ` ${info.level}` : ''}`;
  }
  if (el.passStrengthFill) {
    const pct = pwd ? Math.max(12, Math.round((info.passed / 5) * 100)) : 0;
    el.passStrengthFill.style.width = `${pct}%`;
    el.passStrengthFill.className = `pass-strength-fill${pwd ? ` ${info.level}` : ''}`;
  }
  if (el.passwordStrengthBox) {
    el.passwordStrengthBox.querySelectorAll('[data-pass-rule]').forEach((node) => {
      const key = node.dataset.passRule;
      node.classList.toggle('met', Boolean(info.rules[key]));
    });
  }

  if (el.passwordConfirmHint && el.inputPasswordConfirm) {
    const conf = el.inputPasswordConfirm.value;
    if (!conf) {
      el.passwordConfirmHint.classList.add('hidden');
      el.passwordConfirmHint.className = 'field-hint hidden';
    } else if (conf === pwd) {
      el.passwordConfirmHint.textContent = 'As senhas conferem ✓';
      el.passwordConfirmHint.className = 'field-hint ok';
    } else {
      el.passwordConfirmHint.textContent = 'As senhas não conferem.';
      el.passwordConfirmHint.className = 'field-hint error';
    }
  }
}

function updateResendButtonUi() {
  if (!el.btnResendCode) return;
  if (state.resendCooldownSec > 0) {
    el.btnResendCode.disabled = true;
    el.btnResendCode.textContent = `Reenviar (${state.resendCooldownSec}s)`;
  } else {
    el.btnResendCode.disabled = false;
    el.btnResendCode.textContent = 'Reenviar código';
  }
}

function startResendCooldown(seconds = 60) {
  clearInterval(state.resendTimer);
  state.resendCooldownSec = Math.max(0, Number(seconds) || 60);
  updateResendButtonUi();
  if (state.resendCooldownSec <= 0) return;
  state.resendTimer = setInterval(() => {
    state.resendCooldownSec = Math.max(0, state.resendCooldownSec - 1);
    updateResendButtonUi();
    if (state.resendCooldownSec <= 0) {
      clearInterval(state.resendTimer);
      state.resendTimer = null;
    }
  }, 1000);
}

function showRegisterVerifyStep(pending) {
  state.pendingRegistration = pending;
  el.formConnect?.classList.add('hidden');
  el.authTabsBar?.classList.add('hidden');
  el.savedSessionBox?.classList.add('hidden');
  el.registerVerifyPanel?.classList.remove('hidden');
  if (el.verifyEmailDisplay) {
    el.verifyEmailDisplay.textContent = pending.maskedEmail || pending.email;
  }
  if (el.inputVerifyCode) {
    el.inputVerifyCode.value = '';
    setTimeout(() => el.inputVerifyCode?.focus(), 40);
  }
  el.verifyError?.classList.add('hidden');
  startResendCooldown(pending.resendInSec || 60);
}

function exitRegisterVerifyStep() {
  state.pendingRegistration = null;
  clearInterval(state.resendTimer);
  state.resendTimer = null;
  state.resendCooldownSec = 0;
  el.registerVerifyPanel?.classList.add('hidden');
  el.formConnect?.classList.remove('hidden');
  el.authTabsBar?.classList.remove('hidden');
  el.verifyError?.classList.add('hidden');
  refreshSavedSessionBanner();
}

function refreshSavedSessionBanner() {
  let origin = '';
  try {
    origin = normalizeServerOrigin(el.inputServerUrl.value);
  } catch {
    el.savedSessionBox.classList.add('hidden');
    return;
  }

  const saved = prefs.sessionsByServer?.[origin];
  if (saved && saved.token && saved.username) {
    const roleLabel = saved.role === 'admin' ? 'Admin' : saved.role === 'mod' ? 'Moderador' : 'Usuário';
    el.savedSessionUser.textContent = `${saved.username} (${roleLabel})`;
    el.savedSessionServer.textContent = 'Sessão salva pronta para entrar';
    el.savedSessionBox.classList.remove('hidden');
  } else {
    el.savedSessionBox.classList.add('hidden');
  }

  // Verifica se o servidor exige código de convite, verificação de e-mail e senha forte no cadastro
  fetch(`${origin}/api/health`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data) return;
      if (el.inviteCodeField) {
        el.inviteCodeField.classList.toggle('hidden', !data.requireInviteCode);
      }
      state.serverAuthCaps = {
        emailVerification: Boolean(data.emailVerification),
        requireEmail: data.requireEmail !== false,
        strongPasswords: data.strongPasswords !== false
      };
      if (state.authMode === 'register') {
        syncAuthModeUi();
      }
    })
    .catch(() => {});
}

function showToast(message, isError = false) {
  clearTimeout(state.toastTimer);
  el.toast.textContent = message;
  el.toast.classList.toggle('error', isError);
  el.toast.classList.remove('hidden');
  state.toastTimer = setTimeout(() => {
    el.toast.classList.add('hidden');
  }, 3200);
}

function setConnectionUi(status, label) {
  el.connectionPill.className = `status-pill ${status}`;
  el.connectionText.textContent = label;
  const chatEnabled = status === 'online' && Boolean(state.currentChannelId);
  el.chatInput.disabled = !chatEnabled;
  el.btnChatSend.disabled = !chatEnabled;
  if (el.btnAttachMedia) el.btnAttachMedia.disabled = !chatEnabled;
}

function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function findUserById(userId) {
  for (const ch of state.serverState.channels) {
    const found = ch.users.find((u) => u.id === userId);
    if (found) return found;
  }
  return null;
}

function findChannelById(channelId) {
  return state.serverState.channels.find((ch) => ch.id === channelId) || null;
}

function updateUserSpeakingDot(userId, isSpeaking) {
  if (!userId) return;
  const dot = document.querySelector(`[data-speaking-dot="${userId}"]`);
  if (dot) {
    dot.classList.toggle('speaking', isSpeaking);
  }
}

function syncUrlChannel(channelId) {
  if (!channelId || IS_TAURI) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('canal', channelId);
    window.history.replaceState({}, '', url.toString());
  } catch {}
}

function getServerInviteUrl(inviteCode) {
  const base = state.serverOrigin || normalizeServerOrigin(el.inputServerUrl.value);
  const url = new URL('/join', base);
  if (inviteCode) url.searchParams.set('convite', inviteCode);
  return url.toString();
}

function getChannelShareUrl(channelId) {
  const base = state.serverOrigin || normalizeServerOrigin(el.inputServerUrl.value);
  const url = new URL('/join', base);
  if (state.activeServer?.inviteCode && !state.activeServer.isMain) {
    url.searchParams.set('convite', state.activeServer.inviteCode);
  }
  if (channelId) url.searchParams.set('canal', channelId);
  return url.toString();
}

function getProtocolInviteUrl(channelId) {
  const base = state.serverOrigin || normalizeServerOrigin(el.inputServerUrl.value);
  const url = new URL('openspeak://connect');
  url.searchParams.set('server', base);
  if (state.activeServer?.inviteCode && !state.activeServer.isMain) {
    url.searchParams.set('convite', state.activeServer.inviteCode);
  }
  if (channelId) url.searchParams.set('canal', channelId);
  return url.toString();
}

const SERVER_GRADIENTS = [
  'linear-gradient(135deg, #2563eb, #38bdf8)',
  'linear-gradient(135deg, #7c3aed, #ec4899)',
  'linear-gradient(135deg, #059669, #34d399)',
  'linear-gradient(135deg, #d97706, #f59e0b)',
  'linear-gradient(135deg, #dc2626, #f97316)',
  'linear-gradient(135deg, #0891b2, #6366f1)'
];

function getServerInitials(name) {
  const words = String(name || 'RS')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return String(name || 'RS').slice(0, 2).toUpperCase();
}

function getServerGradient(serverId, themeColor = '') {
  if (typeof themeColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(themeColor.trim())) {
    const c = themeColor.trim();
    return `linear-gradient(135deg, ${c}, ${c}bb)`;
  }
  let hash = 0;
  const s = String(serverId || 'main');
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return SERVER_GRADIENTS[hash % SERVER_GRADIENTS.length];
}

function syncActiveServerInviteUi() {
  const srv = state.activeServer;
  const hasServer = Boolean(state.connected && state.activeServerId && srv);
  const isGroupAdmin = hasServer && state.role === 'admin';
  const isGroupStaff = hasServer && Boolean(state.role && state.role !== 'user' && state.role !== 'admin');
  const canDeleteGroup = hasServer && Boolean(!srv.isMain && (srv.isOwner || state.isGlobalAdmin));

  if (el.groupBarIcon) {
    el.groupBarIcon.textContent = srv ? srv.icon || getServerInitials(srv.name) : state.connected ? '+' : 'RS';
    el.groupBarIcon.style.background = srv
      ? getServerGradient(srv.id, srv.themeColor)
      : 'rgba(34, 197, 94, 0.18)';
  }
  if (el.groupBarDesc) {
    const desc = srv?.description ? srv.description.trim() : '';
    el.groupBarDesc.textContent = desc;
    el.groupBarDesc.title = desc;
    el.groupBarDesc.classList.toggle('hidden', !desc);
  }
  if (el.onlineCount) {
    el.onlineCount.classList.toggle('hidden', !hasServer);
  }
  if (el.btnCopyServerInvite) {
    el.btnCopyServerInvite.classList.toggle('hidden', !(hasServer && srv?.inviteCode));
  }
  if (el.groupModPill) {
    el.groupModPill.classList.toggle('hidden', !isGroupStaff);
    if (isGroupStaff) {
      const label = state.role === 'mod' && (!state.roleName || state.roleName === 'Moderador')
        ? 'MOD DO GRUPO'
        : state.roleName || 'MOD';
      el.groupModPill.textContent = label;
      const c = /^#[0-9a-fA-F]{6}$/.test(state.roleColor || '') ? state.roleColor : '#38bdf8';
      el.groupModPill.style.color = c;
      el.groupModPill.style.borderColor = `${c}66`;
      el.groupModPill.style.background = `${c}22`;
    }
  }
  if (el.btnGroupAdmin) {
    el.btnGroupAdmin.classList.toggle('hidden', !isGroupAdmin);
  }
  if (el.btnGroupRename) {
    el.btnGroupRename.classList.toggle('hidden', !isGroupAdmin);
  }
  if (el.btnGroupDelete) {
    el.btnGroupDelete.classList.toggle('hidden', !canDeleteGroup);
  }

  const showAppDbMode = state.adminModalMode === 'app' && state.isGlobalAdmin;

  if (el.adminServerInviteBox && el.adminServerInviteUrl) {
    if (srv?.inviteCode && state.role === 'admin') {
      el.adminServerInviteUrl.textContent = getServerInviteUrl(srv.inviteCode);
      el.adminServerInviteBox.classList.remove('hidden');
    } else {
      el.adminServerInviteBox.classList.add('hidden');
    }
  }
  if (el.dbStorageBadge) {
    el.dbStorageBadge.classList.toggle('hidden', !showAppDbMode);
  }
  if (el.btnAdminTabRoles) {
    el.btnAdminTabRoles.classList.toggle('hidden', state.role !== 'admin');
  }
  if (el.btnAdminTabSettings) {
    el.btnAdminTabSettings.classList.toggle('hidden', state.role !== 'admin');
  }
  syncServerSettingsForm();
  if (el.btnAdminTabServers) {
    el.btnAdminTabServers.classList.toggle('hidden', !showAppDbMode);
  }
  if (el.btnAdminTabAccounts) {
    el.btnAdminTabAccounts.textContent =
      showAppDbMode && state.activeServerId === 'main' ? 'Contas no Banco' : 'Membros & Cargos';
  }
  if (el.adminPanelTitle) {
    el.adminPanelTitle.textContent = showAppDbMode
      ? 'Painel do Aplicativo (Banco de Dados)'
      : `Admin do Grupo — ${srv?.name || 'Servidor'}`;
  }
  if (el.formAdminCreateAccount) {
    const canGlobalAccounts = showAppDbMode && state.activeServerId === 'main';
    el.formAdminCreateAccount.classList.toggle('hidden', !canGlobalAccounts);
  }
}

function openInviteExpiredModal(message) {
  if (el.inviteExpiredMessage) {
    el.inviteExpiredMessage.textContent =
      message || 'Este link de convite expirou, foi renovado ou o servidor foi excluído pelo dono.';
  }
  openModal('modal-invite-expired');
}

function openAfkMovedModal(minutes = 10) {
  if (el.afkMovedMessage) {
    const minNum = Math.max(1, Number(minutes) || 10);
    el.afkMovedMessage.textContent = `Você ficou com o microfone ou áudio mutado por ${minNum} ${minNum === 1 ? 'minuto' : 'minutos'} e foi movido automaticamente para a sala AFK.`;
  }
  openModal('modal-afk-moved');
}

function openAfkReservedModal() {
  if (el.btnGoAfkSettings) {
    el.btnGoAfkSettings.classList.toggle('hidden', state.role !== 'admin');
  }
  openModal('modal-afk-reserved');
}

function renderActiveVoiceBar() {
  if (!el.activeVoiceBar || !el.activeVoiceLabel) return;
  const inVoice = Boolean(state.connected && state.currentChannelId);
  el.activeVoiceBar.classList.toggle('hidden', !inVoice);
  if (!inVoice) return;

  const sameServer = !state.voiceServerId || state.voiceServerId === state.activeServerId;
  const chObj = sameServer ? findChannelById(state.currentChannelId) : null;
  const chName = chObj?.name || state.voiceChannelName || state.currentChannelId;
  state.voiceChannelName = chName;

  if (sameServer) {
    el.activeVoiceLabel.textContent = `Em voz: #${chName}`;
    el.btnJumpVoiceServer.title = `Conectado em #${chName}`;
  } else {
    const srvName = state.voiceServerName || 'outro grupo';
    el.activeVoiceLabel.textContent = `Em voz: ${srvName} › #${chName}`;
    el.btnJumpVoiceServer.title = `Clique para voltar ao grupo "${srvName}"`;
  }
}

function updateServerEditPreview() {
  const srv = state.activeServer;
  const nameVal = (el.inputSrvEditName?.value || srv?.name || 'Servidor').trim();
  const iconVal = (el.inputSrvEditIcon?.value || '').trim();
  const descVal = (el.inputSrvEditDesc?.value || '').trim();
  const colorVal = state.editServerThemeColor || '';

  if (el.srvEditPreviewIcon) {
    el.srvEditPreviewIcon.textContent = iconVal || getServerInitials(nameVal);
    el.srvEditPreviewIcon.style.background = getServerGradient(srv?.id || 'main', colorVal);
  }
  if (el.srvEditPreviewName) {
    el.srvEditPreviewName.textContent = nameVal || 'Nome do Servidor';
  }
  if (el.srvEditPreviewDesc) {
    el.srvEditPreviewDesc.textContent = descVal || 'Sem descrição definida';
  }
}

function syncServerSettingsForm() {
  const srv = state.activeServer;
  if (el.inputSrvEditName) {
    el.inputSrvEditName.value = srv?.name || '';
  }
  if (el.inputSrvEditIcon) {
    el.inputSrvEditIcon.value = srv?.icon || '';
  }
  if (el.inputSrvEditDesc) {
    el.inputSrvEditDesc.value = srv?.description || '';
  }
  if (el.inputSrvEditWelcome) {
    el.inputSrvEditWelcome.value = srv?.welcomeMessage || '';
  }
  if (el.inputSrvEditMaxUsers) {
    el.inputSrvEditMaxUsers.value = String(srv?.maxUsersPerChannel || 16);
  }
  state.editServerThemeColor = srv?.themeColor || '';
  el.srvThemeColors?.querySelectorAll('[data-srv-color]').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.srvColor || '') === state.editServerThemeColor);
  });
  updateServerEditPreview();

  if (el.checkServerAfkEnabled) {
    el.checkServerAfkEnabled.checked = Boolean(srv?.afkEnabled);
  }
  if (el.inputServerAfkMinutes) {
    el.inputServerAfkMinutes.value = String(srv?.afkTimeoutMinutes || 10);
  }
  if (el.serverAfkMinutesField && el.checkServerAfkEnabled) {
    const on = el.checkServerAfkEnabled.checked;
    el.serverAfkMinutesField.style.opacity = on ? '1' : '0.55';
  }
}

function renderServerRail() {
  if (!el.serverRailList) return;
  el.serverRailList.replaceChildren();
  const frag = document.createDocumentFragment();

  for (const srv of state.servers) {
    const wrap = document.createElement('div');
    const isVoiceSrv = Boolean(state.currentChannelId && state.voiceServerId === srv.id);
    wrap.className = `server-rail-item${srv.id === state.activeServerId ? ' active' : ''}${isVoiceSrv ? ' in-voice' : ''}`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'server-rail-btn';
    btn.textContent = srv.icon || getServerInitials(srv.name);
    btn.title = `${srv.name}${srv.description ? ` — ${srv.description}` : ''}${srv.role === 'admin' ? ' (Admin)' : srv.role === 'mod' ? ' (Mod)' : ''}\nBotão direito para convite/opções`;
    if (srv.id === state.activeServerId) {
      btn.style.background = getServerGradient(srv.id, srv.themeColor);
      btn.style.color = '#ffffff';
    } else if (srv.themeColor && /^#[0-9a-fA-F]{6}$/.test(srv.themeColor)) {
      btn.style.borderColor = `${srv.themeColor}88`;
    }

    btn.addEventListener('click', () => {
      if (!state.connected || srv.id === state.activeServerId) return;
      sendWs({ type: 'switch-server', serverId: srv.id });
    });

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openServerContextMenu(srv, e.clientX, e.clientY);
    });

    wrap.appendChild(btn);
    frag.appendChild(wrap);
  }

  el.serverRailList.appendChild(frag);
}

function openServerContextMenu(srv, x, y) {
  const frag = document.createDocumentFragment();

  const header = document.createElement('div');
  header.className = 'ctx-header';
  const title = document.createElement('span');
  title.className = 'ctx-title';
  title.textContent = srv.name;
  header.appendChild(title);
  if (srv.role === 'admin') {
    const b = document.createElement('span');
    b.className = 'admin-badge';
    b.textContent = 'ADMIN';
    header.appendChild(b);
  }
  frag.appendChild(header);

  if (srv.inviteCode) {
    const btnCopy = document.createElement('button');
    btnCopy.type = 'button';
    btnCopy.className = 'ctx-item';
    btnCopy.textContent = '🔗 Copiar link de convite';
    btnCopy.addEventListener('click', async () => {
      const link = getServerInviteUrl(srv.inviteCode);
      try {
        await navigator.clipboard.writeText(link);
        showToast(`Link de convite de "${srv.name}" copiado!`);
      } catch {
        showToast(link);
      }
      closeContextMenu();
    });
    frag.appendChild(btnCopy);
  }

  if (srv.role === 'admin') {
    const btnRename = document.createElement('button');
    btnRename.type = 'button';
    btnRename.className = 'ctx-item';
    btnRename.textContent = 'Renomear servidor';
    btnRename.addEventListener('click', () => {
      closeContextMenu();
      state.renamingServerId = srv.id;
      el.inputRenameServerName.value = srv.name;
      openModal('modal-rename-server');
      el.inputRenameServerName.focus();
    });
    frag.appendChild(btnRename);

    const btnRegen = document.createElement('button');
    btnRegen.type = 'button';
    btnRegen.className = 'ctx-item';
    btnRegen.textContent = 'Gerar novo link de convite';
    btnRegen.addEventListener('click', () => {
      sendWs({ type: 'regenerate-invite', serverId: srv.id });
      closeContextMenu();
    });
    frag.appendChild(btnRegen);
  }

  if (!srv.isMain) {
    const div = document.createElement('div');
    div.className = 'ctx-divider';
    frag.appendChild(div);

    if (srv.isOwner || state.isGlobalAdmin) {
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'ctx-item danger';
      btnDel.textContent = 'Excluir servidor';
      btnDel.addEventListener('click', () => {
        closeContextMenu();
        if (window.confirm(`Tem certeza que deseja excluir o servidor "${srv.name}" e todas as suas salas?`)) {
          sendWs({ type: 'delete-server', serverId: srv.id });
        }
      });
      frag.appendChild(btnDel);
    } else {
      const btnLeave = document.createElement('button');
      btnLeave.type = 'button';
      btnLeave.className = 'ctx-item danger';
      btnLeave.textContent = 'Sair do servidor';
      btnLeave.addEventListener('click', () => {
        sendWs({ type: 'leave-server', serverId: srv.id });
        closeContextMenu();
      });
      frag.appendChild(btnLeave);
    }
  }

  el.contextMenu.replaceChildren(frag);
  positionContextMenu(x, y);
}

function renderBookmarks() {
  el.bookmarksList?.replaceChildren();
  el.bookmarksSection?.classList.add('hidden');
}

function acquireTabLock() {
  if (state.releaseTabLock || !navigator.locks?.request) return;
  navigator.locks
    .request('openspeak-voice-session', { mode: 'shared' }, () => {
      return new Promise((resolve) => {
        state.releaseTabLock = () => {
          state.releaseTabLock = null;
          resolve();
        };
      });
    })
    .catch(() => {});
}

function releaseTabLock() {
  if (state.releaseTabLock) {
    state.releaseTabLock();
  }
}

async function requestExitCurrentClient() {
  if (IS_TAURI && window.__TAURI__?.core?.invoke) {
    try {
      await window.__TAURI__.core.invoke('exit_app');
      return true;
    } catch {}
  }
  try {
    window.close();
  } catch {}
  return false;
}

function closeAllOverlayModals(exceptId = null) {
  document.querySelectorAll('.modal-backdrop').forEach((node) => {
    if (node.id && node.id !== exceptId) {
      closeModal(node.id);
    }
  });
}

function notifyServerDisconnect({ logout = false, useBeacon = false } = {}) {
  const token = state.authToken;
  const origin = state.serverOrigin || getDefaultServerOrigin();
  if (!token || !origin) return Promise.resolve();
  const payload = JSON.stringify({
    token,
    clientInstanceId: CLIENT_INSTANCE_ID,
    logout: Boolean(logout)
  });
  const url = `${origin}/api/auth/disconnect`;
  if (useBeacon && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
      if (navigator.sendBeacon(url, blob)) return Promise.resolve();
    } catch {}
  }
  return fetch(url, {
    method: 'POST',
    keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: payload
  }).catch(() => {});
}

function showSessionClosedOverlay({ title, message, hint }) {
  state.sessionConflictActive = false;
  state.sessionClosedOverlayActive = true;
  state.intentionalDisconnect = true;
  closeAllOverlayModals('modal-session-closed');
  if (el.sessionClosedTitle) el.sessionClosedTitle.textContent = title || 'Sessão encerrada';
  if (el.sessionClosedMessage) {
    el.sessionClosedMessage.textContent =
      message || 'Esta sessão foi encerrada porque só é permitido 1 acesso por conta ao mesmo tempo.';
  }
  if (el.sessionClosedHint) {
    el.sessionClosedHint.textContent =
      hint || (IS_TAURI ? 'Você pode fechar o aplicativo ou voltar para o login.' : 'Você pode fechar esta aba com segurança.');
  }
  if (el.btnSessionClosedExit) {
    el.btnSessionClosedExit.textContent = IS_TAURI ? 'Fechar Aplicativo' : 'Fechar esta aba';
  }
  openModal('modal-session-closed');
}

function openSessionConflictModal(conflict) {
  state.sessionConflictActive = true;
  state.sessionClosedOverlayActive = false;
  stopPingLoop();
  setConnectionUi('offline', 'Sessão duplicada');

  const existingType = conflict?.existingClientType === 'desktop' ? 'desktop' : 'web';
  const currentType = conflict?.currentClientType === 'desktop' ? 'desktop' : CLIENT_TYPE;

  if (el.sessionConflictMessage) {
    el.sessionConflictMessage.textContent =
      conflict?.message ||
      'Sua conta já está conectada em outro local. Não é permitido ficar logado em dois lugares ao mesmo tempo.';
  }
  if (el.sessionConflictVoiceNote) {
    el.sessionConflictVoiceNote.classList.toggle('hidden', !conflict?.inVoiceChannel);
  }

  let useHereLabel = 'Continuar aqui e desconectar o outro acesso';
  let keepOtherLabel = 'Manter o outro acesso e fechar aqui';

  if (currentType === 'web' && existingType === 'desktop') {
    useHereLabel = 'Continuar no Navegador e fechar o Aplicativo';
    keepOtherLabel = 'Manter o Aplicativo e fechar este Navegador';
  } else if (currentType === 'desktop' && existingType === 'web') {
    useHereLabel = 'Continuar no Aplicativo e desconectar o Navegador';
    keepOtherLabel = 'Manter o Navegador e fechar o Aplicativo';
  } else if (currentType === 'desktop' && existingType === 'desktop') {
    useHereLabel = 'Continuar neste PC e desconectar o outro PC';
    keepOtherLabel = 'Manter no outro PC e fechar o Aplicativo aqui';
  } else {
    useHereLabel = 'Continuar aqui e desconectar o outro navegador';
    keepOtherLabel = 'Manter o outro navegador e encerrar aqui';
  }

  if (el.btnConflictUseHere) {
    el.btnConflictUseHere.textContent = useHereLabel;
    el.btnConflictUseHere.disabled = false;
  }
  if (el.btnConflictKeepOther) {
    el.btnConflictKeepOther.textContent = keepOtherLabel;
    el.btnConflictKeepOther.disabled = false;
  }

  closeAllOverlayModals('modal-session-conflict');
  openModal('modal-session-conflict');
}

function connectWebSocket() {
  clearTimeout(state.reconnectTimer);
  if (!state.authToken) {
    openModal('modal-connect');
    return;
  }
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  state.intentionalDisconnect = false;
  state.sessionConflictActive = false;
  state.sessionClosedOverlayActive = false;
  closeModal('modal-session-closed');
  setConnectionUi('connecting', 'Conectando...');

  let wsUrl;
  try {
    state.serverOrigin = normalizeServerOrigin(getDefaultServerOrigin());
    wsUrl = buildWsUrlFromOrigin(state.serverOrigin);
  } catch {
    showToast('Endereço de servidor inválido.', true);
    setConnectionUi('offline', 'Offline');
    openModal('modal-connect');
    return;
  }

  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    acquireTabLock();
    const pendingInvite = INITIAL_INVITE_CODE;
    const pendingChannel = INITIAL_CHANNEL_ID;
    INITIAL_INVITE_CODE = null;
    INITIAL_CHANNEL_ID = null;
    const forceTakeover = Boolean(state.nextHelloForceTakeover);
    state.nextHelloForceTakeover = false;
    const helloPayload = {
      type: 'hello',
      token: state.authToken,
      clientType: CLIENT_TYPE,
      clientInstanceId: CLIENT_INSTANCE_ID,
      forceTakeover: forceTakeover || undefined,
      inviteCode: pendingInvite || state.pendingHelloPayload?.inviteCode || undefined,
      serverId:
        pendingInvite || state.pendingHelloPayload?.inviteCode
          ? undefined
          : prefs.lastServerByOrigin?.[state.serverOrigin] || undefined,
      channelId: state.currentChannelId || pendingChannel || state.pendingHelloPayload?.channelId || undefined
    };
    state.pendingHelloPayload = helloPayload;
    sendWs(helloPayload);
    startPingLoop();
  };

  ws.onmessage = async (event) => {
    if (state.ws !== ws) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'session-probe': {
        sendWs({ type: 'session-probe-ack', ts: msg.ts });
        break;
      }

      case 'session-conflict': {
        openSessionConflictModal(msg);
        break;
      }

      case 'session-replaced': {
        state.intentionalDisconnect = true;
        state.sessionConflictActive = false;
        state.pendingHelloPayload = null;
        stopPingLoop();
        stopScreenShare({ notifyServer: false, silent: true });
        stopWatchingScreen({ notifyServer: false, silent: true });
        rtc.closeAll();
        audio.stopRawMic();
        audio.playCue('alert');

        const replacedMsg =
          msg.message ||
          'Sua conta foi conectada em outro local. Esta sessão foi encerrada porque só é permitido 1 acesso por vez.';

        if (IS_TAURI && msg.closeDesktopApp) {
          showSessionClosedOverlay({
            title: 'Aplicativo encerrado',
            message: replacedMsg,
            hint: 'Fechando o Ricardinho Speak Desktop...'
          });
          requestExitCurrentClient();
        } else {
          showSessionClosedOverlay({
            title: 'Sessão encerrada',
            message: replacedMsg,
            hint: IS_TAURI
              ? 'Sua conta foi aberta em outro computador. Você pode fechar o aplicativo ou voltar para o login.'
              : 'Você pode fechar esta aba com segurança.'
          });
          if (!IS_TAURI) {
            try {
              window.close();
            } catch {}
          }
        }
        break;
      }

      case 'welcome': {
        state.sessionConflictActive = false;
        state.sessionClosedOverlayActive = false;
        state.pendingHelloPayload = null;
        closeModal('modal-session-conflict');
        closeModal('modal-session-closed');
        state.connected = true;
        state.userId = msg.userId;
        rtc.setSelfId(msg.userId);
        state.username = msg.username || state.username;
        state.nickname = msg.nickname || state.username;
        state.userTag = msg.tag || state.userTag || '';
        state.userEmail = msg.email || '';
        state.role = msg.role || 'user';
        state.roleName = msg.roleName || (state.role === 'admin' ? 'Admin' : state.role === 'mod' ? 'Moderador' : 'Usuário');
        state.roleColor = msg.roleColor || '';
        state.permissions = msg.permissions || {};
        state.serverRoles = Array.isArray(msg.serverRoles) ? msg.serverRoles : [];
        state.isGlobalAdmin = Boolean(msg.isGlobalAdmin);
        state.activeServerId = msg.activeServerId || null;
        state.activeServer = msg.activeServer || null;
        state.servers = Array.isArray(msg.servers) ? msg.servers : [];
        state.createdAt = msg.createdAt || null;
        if (msg.storageType) updateStorageBadge(msg.storageType);
        state.currentChannelId = msg.currentChannelId || null;
        state.voiceServerId = msg.voiceServerId || null;
        state.voiceServerName = msg.voiceServerName || '';
        state.voiceChannelName = msg.channelName || '';
        state.serverState = msg.state || { serverId: null, channels: [], totalUsers: 0 };
        audio.setServerMuted(false);
        audio.setChannelAfk(Boolean(msg.channelAfk));
        audio.setChannelMuted(Boolean(msg.channelMuted || msg.channelAfk));
        rtc.setIceServers(msg.iceServers);

        if (state.serverOrigin && state.authToken) {
          if (state.rememberLogin) {
            prefs.sessionsByServer[state.serverOrigin] = {
              token: state.authToken,
              username: state.username,
              role: state.role
            };
          } else {
            delete prefs.sessionsByServer[state.serverOrigin];
          }
          if (state.activeServerId) {
            prefs.lastServerByOrigin[state.serverOrigin] = state.activeServerId;
          } else {
            delete prefs.lastServerByOrigin[state.serverOrigin];
          }
          prefs.nickname = state.nickname || state.username;
          savePrefs(prefs);
        }

        el.serverName.textContent = msg.serverName || 'Nenhum grupo ainda';
        el.selfNickname.textContent = state.nickname || state.username;
        setConnectionUi('online', 'Conectado');
        syncAdminButton();
        syncActiveServerInviteUi();
        syncVoiceButtons();
        renderActiveVoiceBar();
        renderServerRail();

        renderChannelTree();
        renderActiveChannelHeader();
        renderLiveStreamsBar();
        renderChatHistory(msg.messages || []);
        if (msg.currentChannelId) syncUrlChannel(msg.currentChannelId);
        appendSystemMessage(
          !state.activeServerId
            ? 'Conectado! Clique no botão "+" na barra lateral esquerda para entrar em um servidor com convite ou criar o seu.'
            : state.activeServer?.welcomeMessage
              ? state.activeServer.welcomeMessage
              : msg.currentChannelId
                ? `Conectado a ${msg.serverName}.`
                : `Conectado a ${msg.serverName}. Clique em uma sala à esquerda para entrar na voz.`
        );
        if (msg.notice) showToast(msg.notice);
        if (msg.expiredInvite) {
          openInviteExpiredModal(msg.inviteError);
        } else if (msg.inviteError) {
          showToast(msg.inviteError, true);
        }

        if (state.pendingEnableMic) {
          state.pendingEnableMic = false;
          if (!audio.rawMicStream) {
            await setupMicrophone(true);
          }
        } else if (!audio.rawMicStream) {
          el.audioBannerText.textContent = 'Você entrou em modo ouvinte (microfone desativado).';
          el.audioBanner.classList.remove('hidden');
          updateVoiceModeLabel();
        }

        if (audio.muted || audio.deafened) {
          sendWs({ type: 'user-state', muted: audio.muted, deafened: audio.deafened });
        }

        if (state.sessionAdminToken) {
          sendWs({ type: 'auth-admin', token: state.sessionAdminToken });
        }

        await rtc.connectToPeers(Array.isArray(msg.peers) ? msg.peers : []);

        if (msg.passwordRequiredChannel) {
          handleChannelClick(msg.passwordRequiredChannel);
        }
        break;
      }

      case 'server-switched': {
        closeContextMenu();
        closeModal('modal-password');
        closeModal('modal-bans');
        state.activeServerId = msg.activeServerId || null;
        state.activeServer = msg.activeServer || null;
        if (Array.isArray(msg.servers)) state.servers = msg.servers;
        state.role = msg.role || 'user';
        state.roleName = msg.roleName || (state.role === 'admin' ? 'Admin' : state.role === 'mod' ? 'Moderador' : 'Usuário');
        state.roleColor = msg.roleColor || '';
        state.permissions = msg.permissions || {};
        state.serverRoles = Array.isArray(msg.serverRoles) ? msg.serverRoles : [];
        state.serverState = msg.state || { serverId: null, channels: [], totalUsers: 0 };

        if (msg.voiceChanged) {
          stopScreenShare({ notifyServer: false, silent: true });
          stopWatchingScreen({ notifyServer: false, silent: true });
          rtc.closeAll();
          state.currentChannelId = msg.currentChannelId || null;
          state.voiceServerId = msg.voiceServerId || null;
          state.voiceServerName = msg.voiceServerName || '';
          state.voiceChannelName = msg.channelName || '';
          audio.setServerMuted(false);
          audio.setChannelAfk(Boolean(msg.channelAfk));
          audio.setChannelMuted(Boolean(msg.channelMuted || msg.channelAfk));
          renderChatHistory(msg.messages || []);
          if (msg.currentChannelId) syncUrlChannel(msg.currentChannelId);
        } else {
          // Navegando em outro servidor sem desconectar da sala atual
          if (msg.voiceServerId !== undefined) state.voiceServerId = msg.voiceServerId || null;
          if (msg.voiceServerName !== undefined) state.voiceServerName = msg.voiceServerName || '';
          if (msg.channelName !== undefined && msg.currentChannelId) state.voiceChannelName = msg.channelName || state.voiceChannelName;
        }

        if (state.serverOrigin) {
          if (state.activeServerId) {
            prefs.lastServerByOrigin[state.serverOrigin] = state.activeServerId;
          } else {
            delete prefs.lastServerByOrigin[state.serverOrigin];
          }
          savePrefs(prefs);
        }

        el.serverName.textContent = msg.serverName || state.activeServer?.name || 'Nenhum grupo ainda';
        setConnectionUi('online', 'Conectado');
        syncAdminButton();
        syncActiveServerInviteUi();
        syncVoiceButtons();
        renderActiveVoiceBar();
        renderServerRail();
        renderChannelTree();
        renderActiveChannelHeader();
        renderLiveStreamsBar();
        if (state.activeServer?.welcomeMessage && !msg.voiceChanged) {
          appendSystemMessage(`[${state.activeServer.name}] ${state.activeServer.welcomeMessage}`);
        }
        if (msg.notice) showToast(msg.notice);

        if (msg.voiceChanged && Array.isArray(msg.peers) && msg.peers.length > 0) {
          await rtc.connectToPeers(msg.peers);
        }
        if (msg.passwordRequiredChannel) {
          handleChannelClick(msg.passwordRequiredChannel);
        }
        break;
      }

      case 'servers-list': {
        if (Array.isArray(msg.servers)) {
          state.servers = msg.servers;
          state.activeServer =
            state.servers.find((s) => s.id === state.activeServerId) || state.activeServer;
          if (state.activeServer?.name) {
            el.serverName.textContent = state.activeServer.name;
          }
          renderServerRail();
          syncActiveServerInviteUi();
        }
        if (msg.notice) showToast(msg.notice);
        break;
      }

      case 'state': {
        state.serverState = msg.state;
        renderChannelTree();
        renderActiveChannelHeader();
        renderActiveVoiceBar();
        renderLiveStreamsBar();
        renderScreenStage();
        break;
      }

      case 'screen-watcher': {
        if (!state.screenSharing || !state.screenStream) break;
        const watcherId = msg.watcherId;
        if (!watcherId) break;
        if (msg.watching) {
          state.screenWatchers.add(watcherId);
          const preset = getScreenPreset(state.screenResolution, state.screenFps);
          rtc.attachScreenToPeer(watcherId, state.screenStream, {
            maxBitrate: preset.maxBitrate,
            maxFramerate: preset.fps
          });
        } else {
          state.screenWatchers.delete(watcherId);
          rtc.detachScreenFromPeer(watcherId);
        }
        renderScreenStage();
        break;
      }

      case 'screen-share-stopped': {
        if (state.watchingStreamerId && state.watchingStreamerId === msg.userId) {
          stopWatchingScreen({ notifyServer: false, silent: false });
        }
        renderLiveStreamsBar();
        break;
      }

      case 'speaking': {
        updateUserSpeakingDot(msg.userId, msg.speaking);
        break;
      }

      case 'channel-joined': {
        stopScreenShare({ notifyServer: false, silent: true });
        stopWatchingScreen({ notifyServer: false, silent: true });
        state.currentChannelId = msg.channelId;
        state.voiceServerId = msg.voiceServerId || state.activeServerId;
        state.voiceServerName = msg.voiceServerName || state.activeServer?.name || '';
        state.voiceChannelName = msg.channelName || '';
        audio.setChannelAfk(Boolean(msg.channelAfk));
        audio.setChannelMuted(Boolean(msg.channelMuted || msg.channelAfk));
        setConnectionUi('online', 'Conectado');
        syncVoiceButtons();
        renderActiveVoiceBar();
        renderServerRail();
        closeContextMenu();
        closeModal('modal-password');
        renderChannelTree();
        renderActiveChannelHeader();
        renderLiveStreamsBar();
        renderChatHistory(msg.messages || []);
        syncUrlChannel(msg.channelId);

        const ch = findChannelById(msg.channelId);
        const chName = msg.channelName || (ch ? ch.name : msg.channelId);
        const selfDisplay = state.nickname || state.username;
        if (msg.afkAutoMoved) {
          appendSystemMessage(`Você foi movido automaticamente para a sala #${chName} por inatividade.`);
          openAfkMovedModal(msg.afkMinutes || state.activeServer?.afkTimeoutMinutes || 10);
          audio.notify('afk-moved', { nickname: selfDisplay, channelName: chName });
        } else if (msg.movedBy) {
          appendSystemMessage(`Você foi movido para #${chName} por ${msg.movedBy}.`);
          showToast(`Movido para #${chName} por ${msg.movedBy}`);
          audio.notify('moved', { nickname: selfDisplay, channelName: chName });
        } else {
          appendSystemMessage(`Você entrou em #${chName}.`);
          audio.notify('self-join', { nickname: selfDisplay, channelName: chName });
          if (msg.channelAfk) {
            appendSystemMessage('Sala AFK: seu microfone e áudio ficam bloqueados enquanto você estiver aqui.');
            showToast('Sala AFK: microfone e áudio bloqueados aqui.');
          } else if (msg.channelMuted) {
            appendSystemMessage('Esta é uma sala mutada: o microfone fica bloqueado enquanto você estiver aqui.');
            showToast('Sala mutada: seu microfone está bloqueado aqui.');
          }
        }

        await rtc.connectToPeers(msg.peers || []);
        break;
      }

      case 'channel-left': {
        stopScreenShare({ notifyServer: false, silent: true });
        stopWatchingScreen({ notifyServer: false, silent: true });
        rtc.closeAll();
        state.currentChannelId = null;
        state.voiceServerId = null;
        state.voiceServerName = '';
        state.voiceChannelName = '';
        audio.setChannelAfk(false);
        audio.setChannelMuted(false);
        audio.setServerMuted(false);
        setConnectionUi('online', 'Conectado');
        syncVoiceButtons();
        renderActiveVoiceBar();
        renderServerRail();
        renderChannelTree();
        renderActiveChannelHeader();
        renderLiveStreamsBar();
        renderChatHistory([]);
        appendSystemMessage('Você desconectou da sala de voz. Clique em qualquer sala para entrar novamente.');
        if (msg.notice) showToast(msg.notice);
        break;
      }

      case 'channel-muted': {
        if (msg.channelId === state.currentChannelId) {
          const isMutedRoom = Boolean(msg.mutedRoom);
          audio.setChannelMuted(isMutedRoom);
          syncVoiceButtons();
          audio.playCue(isMutedRoom ? 'alert' : 'unmute');
          showToast(
            isMutedRoom
              ? `Esta sala foi mutada por ${msg.by || 'Admin'}: seu microfone está bloqueado aqui.`
              : `Microfone liberado nesta sala por ${msg.by || 'Admin'}.`,
            isMutedRoom
          );
          appendSystemMessage(
            isMutedRoom
              ? `Sala configurada como mutada por ${msg.by || 'Admin'} (microfone bloqueado).`
              : `Bloqueio de microfone da sala removido por ${msg.by || 'Admin'}.`
          );
        }
        break;
      }

      case 'admin-auth': {
        state.role = typeof msg.role === 'string' && msg.role.trim() ? msg.role.trim() : 'user';
        state.roleName =
          msg.roleName || (state.role === 'admin' ? 'Admin' : state.role === 'mod' ? 'Moderador' : 'Usuário');
        state.roleColor = msg.roleColor || '';
        if (typeof msg.isGlobalAdmin === 'boolean') {
          state.isGlobalAdmin = msg.isGlobalAdmin;
        }
        if (msg.permissions && typeof msg.permissions === 'object') {
          state.permissions = msg.permissions;
        }
        if (state.serverOrigin && prefs.sessionsByServer[state.serverOrigin]) {
          prefs.sessionsByServer[state.serverOrigin].role = state.role;
          savePrefs(prefs);
        }
        syncAdminButton();
        syncActiveServerInviteUi();
        closeModal('modal-admin');
        renderChannelTree();
        syncChatDeleteButtons();
        if (msg.permissionsUpdated) {
          showToast(`Suas permissões (${state.roleName}) foram atualizadas por ${msg.by || 'Admin'}!`);
        } else if (state.role === 'admin') {
          showToast(
            msg.by
              ? `Você foi promovido a Admin por ${msg.by}!`
              : 'Admin ativo!'
          );
        } else if (state.role !== 'user') {
          showToast(
            msg.by
              ? `Você recebeu o cargo "${state.roleName}" (definido por ${msg.by})!`
              : `Cargo "${state.roleName}" ativo!`
          );
        } else {
          showToast('Seu cargo agora é Usuário Comum.');
        }
        break;
      }

      case 'roles-list': {
        state.serverRoles = Array.isArray(msg.roles) ? msg.roles : [];
        if (msg.notice) showToast(msg.notice);
        renderRolesList();
        renderAccountsList();
        break;
      }

      case 'accounts-list': {
        state.accounts = Array.isArray(msg.accounts) ? msg.accounts : [];
        if (msg.storageType) updateStorageBadge(msg.storageType);
        if (msg.notice) showToast(msg.notice);
        renderAccountsList();
        break;
      }

      case 'all-servers-list': {
        state.allServers = Array.isArray(msg.servers) ? msg.servers : [];
        if (msg.storageType) updateStorageBadge(msg.storageType);
        renderAllServersList();
        break;
      }

      case 'nickname-changed': {
        const nextNick = msg.nickname || state.username;
        state.nickname = nextNick;
        if (msg.tag) state.userTag = msg.tag;
        prefs.nickname = nextNick;
        savePrefs(prefs);
        el.selfNickname.textContent = nextNick;
        syncAdminButton();
        if (!el.modalProfile.classList.contains('hidden')) {
          populateProfileModal();
        }
        showToast(
          state.userTag
            ? `Apelido alterado para "${nextNick}#${state.userTag}"!`
            : `Apelido alterado para "${nextNick}"!`
        );
        break;
      }

      case 'password-changed': {
        if (typeof msg.token === 'string' && msg.token) {
          state.authToken = msg.token;
          if (state.serverOrigin && prefs.sessionsByServer[state.serverOrigin]) {
            prefs.sessionsByServer[state.serverOrigin].token = msg.token;
            savePrefs(prefs);
          }
        }
        el.inputCurrentPass.value = '';
        el.inputNewPass.value = '';
        if (el.inputNewPassConfirm) el.inputNewPassConfirm.value = '';
        el.changePassError.classList.add('hidden');
        showToast('Senha alterada com sucesso!');
        break;
      }

      case 'server-muted': {
        audio.setServerMuted(Boolean(msg.serverMuted));
        syncVoiceButtons();
        audio.playCue(msg.serverMuted ? 'alert' : 'unmute');
        showToast(
          msg.serverMuted
            ? `Seu microfone foi mutado pelo Admin (${msg.by}).`
            : `Seu microfone foi liberado pelo Admin (${msg.by}).`,
          Boolean(msg.serverMuted)
        );
        break;
      }

      case 'kicked': {
        state.intentionalDisconnect = true;
        audio.playCue('alert');
        showToast(`Você foi kickado por ${msg.by}: ${msg.reason}`, true);
        appendSystemMessage(`Kickado por ${msg.by}: ${msg.reason}`);
        break;
      }

      case 'banned': {
        state.intentionalDisconnect = true;
        audio.playCue('alert');
        showToast(`Você foi banido por ${msg.by}: ${msg.reason}`, true);
        appendSystemMessage(`Banido por ${msg.by}: ${msg.reason}`);
        break;
      }

      case 'bans-list': {
        state.bans = Array.isArray(msg.bans) ? msg.bans : [];
        renderBansList();
        break;
      }

      case 'peer-joined': {
        if (msg.channelId === state.currentChannelId && msg.user) {
          appendSystemMessage(`${msg.user.nickname} entrou na sala.`);
          if (!msg.wasMoved) {
            audio.notify('peer-join', { nickname: msg.user.nickname });
          }
        }
        break;
      }

      case 'peer-left': {
        if (msg.channelId === state.currentChannelId) {
          const prevUser = findUserById(msg.userId);
          const leftNick = msg.nickname || prevUser?.nickname || '';
          rtc.removePeer(msg.userId);
          if (leftNick) {
            appendSystemMessage(`${leftNick} saiu da sala.`);
            if (!msg.wasMoved) {
              audio.notify('peer-leave', { nickname: leftNick });
            }
          } else if (!msg.wasMoved) {
            audio.notify('peer-leave');
          }
        }
        break;
      }

      case 'signal': {
        await rtc.handleSignal(msg.fromId, msg.data);
        break;
      }

      case 'chat': {
        if (msg.channelId === state.currentChannelId && msg.message) {
          appendChatMessage(msg.message);
        }
        break;
      }

      case 'chat-deleted': {
        if (msg.channelId === state.currentChannelId && msg.messageId) {
          const msgNode = el.chatMessages.querySelector(`[data-message-id="${msg.messageId}"]`);
          if (msgNode) msgNode.remove();
        }
        break;
      }

      case 'pong': {
        break;
      }

      case 'error': {
        if (msg.code === 'WRONG_PASSWORD') {
          el.passwordError.textContent = msg.message || 'Senha incorreta.';
          el.passwordError.classList.remove('hidden');
          el.inputJoinPassword.select();
        } else if (msg.code === 'INVALID_ADMIN_TOKEN') {
          state.sessionAdminToken = '';
          el.adminError.textContent = msg.message || 'Token inválido.';
          el.adminError.classList.remove('hidden');
          el.inputAdminToken.select();
        } else if (msg.code === 'WRONG_CURRENT_PASSWORD') {
          el.changePassError.textContent = msg.message || 'Senha atual incorreta.';
          el.changePassError.classList.remove('hidden');
        } else if (msg.code === 'INVALID_NICKNAME') {
          if (el.changeNickError) {
            el.changeNickError.textContent = msg.message || 'Nick inválido.';
            el.changeNickError.classList.remove('hidden');
          }
          showToast(msg.message || 'Nick inválido.', true);
        } else if (msg.code === 'AUTH_REQUIRED') {
          state.intentionalDisconnect = true;
          state.authToken = '';
          if (state.serverOrigin && prefs.sessionsByServer[state.serverOrigin]) {
            delete prefs.sessionsByServer[state.serverOrigin];
            savePrefs(prefs);
          }
          refreshSavedSessionBanner();
          showToast(msg.message || 'Faça login novamente.', true);
          openModal('modal-connect');
        } else if (msg.code === 'INVALID_INVITE') {
          openInviteExpiredModal(msg.message);
        } else if (msg.code === 'RESERVED_AFK_NAME') {
          openAfkReservedModal();
        } else {
          showToast(msg.message || 'Erro no servidor.', true);
        }
        break;
      }
    }
  };

  ws.onclose = (closeEvent) => {
    if (state.ws !== ws) return;
    stopPingLoop();
    stopScreenShare({ notifyServer: false, silent: true });
    stopWatchingScreen({ notifyServer: false, silent: true });
    state.connected = false;
    state.ws = null;
    rtc.closeAll();
    updateVoicePingSummary();

    if (closeEvent?.code === 4009 && !state.sessionClosedOverlayActive && !state.sessionConflictActive) {
      state.intentionalDisconnect = true;
      audio.stopRawMic();
      showSessionClosedOverlay({
        title: 'Sessão encerrada',
        message: 'Sua conta foi conectada em outro local. Esta sessão foi desconectada porque só é permitido 1 acesso por vez.'
      });
    }

    if (state.sessionConflictActive) {
      setConnectionUi('offline', 'Sessão duplicada');
      return;
    }

    if (state.intentionalDisconnect || state.sessionClosedOverlayActive) {
      releaseTabLock();
      state.sessionAdminToken = '';
      state.servers = [];
      state.activeServer = null;
      state.currentChannelId = null;
      state.voiceServerId = null;
      state.voiceServerName = '';
      state.voiceChannelName = '';
      audio.setChannelAfk(false);
      audio.setChannelMuted(false);
      audio.setServerMuted(false);
      setConnectionUi('offline', 'Offline');
      syncAdminButton();
      syncActiveServerInviteUi();
      renderActiveVoiceBar();
      renderServerRail();
      el.serverName.textContent = 'Desconectado';
      el.onlineCount.textContent = '0 online';
      el.channelTree.replaceChildren();
      refreshSavedSessionBanner();
      if (!state.sessionClosedOverlayActive) {
        closeAllOverlayModals('modal-connect');
        exitRegisterVerifyStep();
        openModal('modal-connect');
      }
    } else {
      setConnectionUi('connecting', 'Reconectando...');
      state.reconnectTimer = setTimeout(connectWebSocket, 1800);
    }
  };

  ws.onerror = () => {
    if (state.ws !== ws) return;
    ws.close();
  };
}

function startPingLoop() {
  stopPingLoop();
  const sendPing = () => sendWs({ type: 'ping', ts: performance.now() });
  sendPing();

  if (typeof Worker !== 'undefined') {
    try {
      const worker = new Worker('/js/keepaliveWorker.js');
      worker.onmessage = (event) => {
        if (event.data?.type === 'tick') {
          sendPing();
        }
      };
      worker.postMessage({ type: 'start', intervalMs: 5000 });
      state.keepaliveWorker = worker;
      return;
    } catch {}
  }

  state.pingTimer = setInterval(sendPing, 5000);
}

function stopPingLoop() {
  if (state.keepaliveWorker) {
    try {
      state.keepaliveWorker.postMessage({ type: 'stop' });
      state.keepaliveWorker.terminate();
    } catch {}
    state.keepaliveWorker = null;
  }
  clearInterval(state.pingTimer);
  state.pingTimer = null;
}

const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
let hiddenAt = 0;

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }

  const wasHiddenMs = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;

  if (
    !state.connected &&
    !state.intentionalDisconnect &&
    !state.autoLoginInProgress &&
    !state.enteringSession &&
    !state.sessionConflictActive &&
    !state.sessionClosedOverlayActive &&
    Boolean(state.authToken) &&
    el.modalConnect.classList.contains('hidden')
  ) {
    connectWebSocket();
    return;
  }

  if (state.connected) {
    sendWs({ type: 'ping', ts: performance.now() });
    // Em celulares (Android/iOS), sair para outro app (ex: WhatsApp) revoga o foco de áudio do navegador;
    // ao voltar para a aba, reconstruímos o motor de áudio + renegociamos WebRTC automaticamente.
    if (IS_MOBILE && wasHiddenMs >= 1000) {
      audio
        .rebuildAudioContext()
        .then(() => rtc.renegotiateAll())
        .catch(() => {});
    } else {
      audio.recoverAudio().catch(() => {});
    }
  }
});

window.addEventListener('focus', () => {
  if (state.connected) {
    audio.recoverAudio().catch(() => {});
  }
});

window.addEventListener('pointerdown', () => {
  if (audio.ctx && audio.ctx.state !== 'running') {
    audio.recoverAudio().catch(() => {});
  }
}, { passive: true });

let deviceChangeTimer = null;
if (navigator.mediaDevices && 'ondevicechange' in navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (!state.connected) return;
    if (!audio.micAvailable && rtc.peers.size === 0) return;
    clearTimeout(deviceChangeTimer);
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = null;
      if (state.connected && (audio.micAvailable || rtc.peers.size > 0)) {
        audio.rebuildAudioContext().catch(() => {});
      }
    }, 600);
  });
}

window.addEventListener('online', () => {
  if (
    !state.connected &&
    !state.intentionalDisconnect &&
    !state.autoLoginInProgress &&
    !state.enteringSession &&
    !state.sessionConflictActive &&
    !state.sessionClosedOverlayActive &&
    Boolean(state.authToken) &&
    el.modalConnect.classList.contains('hidden')
  ) {
    connectWebSocket();
  }
});

// Garante encerramento limpo da sessão ao fechar/recarregar a aba do navegador
if (!IS_TAURI) {
  window.addEventListener('pagehide', () => {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      state.intentionalDisconnect = true;
      notifyServerDisconnect({ useBeacon: true });
      try {
        state.ws.close(1000, 'Tab closed');
      } catch {}
    }
  });
}

async function setupMicrophone(showBannerOnFail = true) {
  try {
    await audio.initMicrophone();
    el.audioBanner.classList.add('hidden');
    updateVoiceModeLabel();
    await rtc.attachLocalStreamToExistingPeers();
    await populateAudioDevices();
    return true;
  } catch (err) {
    updateVoiceModeLabel();
    if (showBannerOnFail) {
      el.audioBannerText.textContent = `Modo ouvinte: ${err.message || 'não foi possível acessar o microfone.'}`;
      el.audioBanner.classList.remove('hidden');
    }
    return false;
  }
}

async function populateAudioDevices() {
  const { inputs, outputs, supportsOutputSelection } = await audio.listDevices();

  el.selectInputDevice.replaceChildren();
  const defIn = document.createElement('option');
  defIn.value = 'default';
  defIn.textContent = 'Padrão do sistema';
  el.selectInputDevice.appendChild(defIn);

  inputs.forEach((dev, idx) => {
    if (dev.deviceId === 'default') return;
    const opt = document.createElement('option');
    opt.value = dev.deviceId;
    opt.textContent = dev.label || `Microfone ${idx + 1}`;
    el.selectInputDevice.appendChild(opt);
  });
  const hasSavedInput =
    !prefs.inputDeviceId ||
    prefs.inputDeviceId === 'default' ||
    inputs.some((d) => d.deviceId === prefs.inputDeviceId);
  el.selectInputDevice.value = hasSavedInput ? prefs.inputDeviceId || 'default' : 'default';

  el.selectOutputDevice.replaceChildren();
  if (!supportsOutputSelection) {
    const opt = document.createElement('option');
    opt.value = 'default';
    opt.textContent = 'Controlado pelo navegador';
    el.selectOutputDevice.appendChild(opt);
    el.selectOutputDevice.disabled = true;
  } else {
    el.selectOutputDevice.disabled = false;
    const defOut = document.createElement('option');
    defOut.value = 'default';
    defOut.textContent = 'Padrão do sistema';
    el.selectOutputDevice.appendChild(defOut);

    outputs.forEach((dev, idx) => {
      if (dev.deviceId === 'default') return;
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Saída de áudio ${idx + 1}`;
      el.selectOutputDevice.appendChild(opt);
    });
    const hasSavedOutput =
      !prefs.outputDeviceId ||
      prefs.outputDeviceId === 'default' ||
      outputs.some((d) => d.deviceId === prefs.outputDeviceId);
    el.selectOutputDevice.value = hasSavedOutput ? prefs.outputDeviceId || 'default' : 'default';
  }
}

// Renderização da Árvore de Canais (Categorias + Salas) com Drag & Drop completo + Menu de Contexto
function clearChannelDragStyles() {
  document
    .querySelectorAll('#channel-tree .dragging-ch, #channel-tree .drop-before, #channel-tree .drop-after, #channel-tree .drop-into, #channel-tree .drop-target')
    .forEach((elNode) => {
      elNode.classList.remove('dragging-ch', 'drop-before', 'drop-after', 'drop-into', 'drop-target');
    });
  document.getElementById('root-drop-zone')?.classList.add('hidden');
}

function sendChannelReorder({ draggedId, draggedIsCategory, targetId = null, targetParentId = null, position = 'after' }) {
  const all = state.serverState.channels || [];

  if (draggedIsCategory) {
    const cats = all.filter((c) => c.isCategory && c.id !== draggedId);
    const targetIdx = cats.findIndex((c) => c.id === targetId);
    const insertAt = targetIdx === -1 ? cats.length : position === 'before' ? targetIdx : targetIdx + 1;
    cats.splice(insertAt, 0, { id: draggedId });
    const updates = cats.map((c, idx) => ({ id: c.id, order: (idx + 1) * 10 }));
    sendWs({ type: 'admin-action', action: 'reorder-channels', updates });
    return;
  }

  const nextParentId = targetParentId || null;
  const siblings = all.filter(
    (c) => !c.isCategory && (c.parentId || null) === nextParentId && c.id !== draggedId
  );

  if (position === 'into' || !targetId) {
    siblings.push({ id: draggedId });
  } else {
    const targetIdx = siblings.findIndex((c) => c.id === targetId);
    const insertAt = targetIdx === -1 ? siblings.length : position === 'before' ? targetIdx : targetIdx + 1;
    siblings.splice(insertAt, 0, { id: draggedId });
  }

  const updates = siblings.map((c, idx) => ({
    id: c.id,
    parentId: nextParentId,
    order: (idx + 1) * 10
  }));
  sendWs({ type: 'admin-action', action: 'reorder-channels', updates });
}

function createRoomNode(ch) {
  const canManage = hasPerm('manageChannels');
  const node = document.createElement('div');
  node.className = 'channel-node';
  node.dataset.channelId = ch.id;

  const row = document.createElement('div');
  row.className = `channel-row ${ch.id === state.currentChannelId ? 'active' : ''}${canManage ? ' draggable-channel' : ''}`;
  row.setAttribute('role', 'treeitem');
  row.dataset.channelId = ch.id;
  row.title = canManage
    ? `${ch.description || ch.name} • Arraste para reordenar ou mover para uma categoria`
    : ch.description || ch.name;

  if (canManage) {
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      e.stopPropagation();
      state.draggingUser = null;
      state.draggingChannel = { id: ch.id, isCategory: false, parentId: ch.parentId || null };
      row.classList.add('dragging-ch');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', `channel:${ch.id}`);
      closeContextMenu();
      if (ch.parentId) {
        document.getElementById('root-drop-zone')?.classList.remove('hidden');
      }
    });
    row.addEventListener('dragend', () => {
      state.draggingChannel = null;
      clearChannelDragStyles();
    });
  }

  // Alvo de soltar (Drag & Drop para mover usuário OU reorganizar sala)
  node.addEventListener('dragover', (e) => {
    if (state.draggingChannel && !state.draggingChannel.isCategory && state.draggingChannel.id !== ch.id) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const rect = row.getBoundingClientRect();
      const isBefore = e.clientY < rect.top + rect.height / 2;
      node.classList.toggle('drop-before', isBefore);
      node.classList.toggle('drop-after', !isBefore);
      return;
    }
    if (!state.draggingUser || state.draggingUser.fromChannelId === ch.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    node.classList.add('drop-target');
  });

  node.addEventListener('dragleave', (e) => {
    if (!node.contains(e.relatedTarget)) {
      node.classList.remove('drop-target', 'drop-before', 'drop-after');
    }
  });

  node.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (state.draggingChannel && !state.draggingChannel.isCategory && state.draggingChannel.id !== ch.id) {
      const rect = row.getBoundingClientRect();
      const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      const dragged = state.draggingChannel;
      state.draggingChannel = null;
      clearChannelDragStyles();
      sendChannelReorder({
        draggedId: dragged.id,
        draggedIsCategory: false,
        targetId: ch.id,
        targetParentId: ch.parentId || null,
        position
      });
      return;
    }

    node.classList.remove('drop-target', 'drop-before', 'drop-after');
    const dragged = state.draggingUser;
    state.draggingUser = null;
    if (!dragged || dragged.fromChannelId === ch.id) return;

    if (dragged.userId === state.userId) {
      handleChannelClick(ch);
    } else if (hasPerm('moveUsers') && canModerateTarget(state.role, dragged.role)) {
      sendWs({
        type: 'admin-action',
        action: 'move',
        targetUserId: dragged.userId,
        targetChannelId: ch.id
      });
    }
  });

  const left = document.createElement('div');
  left.className = 'channel-row-left';

  const icon = document.createElement('span');
  icon.className = 'channel-icon';
  icon.innerHTML = ch.hasPassword
    ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'
    : ch.mutedRoom
      ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#fca5a5" stroke-width="2"><line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>'
      : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';

  const name = document.createElement('span');
  name.className = 'channel-name';
  name.textContent = ch.name;

  left.append(icon, name);

  const meta = document.createElement('div');
  meta.className = 'channel-meta';

  if (ch.isAfk) {
    const afkTag = document.createElement('span');
    afkTag.className = 'channel-afk-tag';
    afkTag.textContent = 'AFK';
    afkTag.title = 'Sala AFK automática: microfone e áudio bloqueados';
    meta.appendChild(afkTag);
  } else if (ch.mutedRoom) {
    const muteTag = document.createElement('span');
    muteTag.className = 'channel-muted-tag';
    muteTag.textContent = 'mutada';
    muteTag.title = 'Sala mutada: microfone bloqueado de habilitar';
    meta.appendChild(muteTag);
  }

  if (!ch.permanent) {
    const tempTag = document.createElement('span');
    tempTag.className = 'temp-tag';
    tempTag.textContent = 'temp';
    meta.appendChild(tempTag);
  }

  const count = document.createElement('span');
  count.className = 'channel-count';
  count.textContent = `${ch.userCount}/${ch.maxUsers}`;
  meta.appendChild(count);

  row.append(left, meta);
  row.addEventListener('click', () => handleChannelClick(ch));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openChannelContextMenu(ch, e.clientX, e.clientY);
  });
  node.appendChild(row);

  if (ch.users.length > 0) {
    const ul = document.createElement('ul');
    ul.className = 'channel-users';

    for (const user of ch.users) {
      const isSelf = user.id === state.userId;
      const inMyChannel = ch.id === state.currentChannelId;
      const canDrag = hasPerm('moveUsers') && (isSelf || canModerateTarget(state.role, user.role));

      const li = document.createElement('li');
      li.className = `user-row${canDrag ? ' draggable-user' : ''}`;
      li.dataset.userId = user.id;

      if (canDrag) {
        li.draggable = true;
        li.title = isSelf
          ? 'Arraste para outra sala • Duplo clique para ver seu perfil'
          : 'Arraste para mover de sala • Duplo clique para ver perfil • Botão direito para opções';

        li.addEventListener('dragstart', (e) => {
          state.draggingUser = { userId: user.id, role: user.role, fromChannelId: ch.id };
          li.classList.add('dragging');
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', user.id);
          closeContextMenu();
          closeUserMiniProfile();
        });

        li.addEventListener('dragend', () => {
          state.draggingUser = null;
          li.classList.remove('dragging');
          document.querySelectorAll('.channel-node.drop-target').forEach((n) => {
            n.classList.remove('drop-target');
          });
        });
      } else if (!isSelf) {
        li.title = 'Duplo clique para ver perfil • Botão direito para volume e opções';
      } else {
        li.title = 'Duplo clique para ver seu perfil';
      }

      li.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openUserMiniProfile(user, ch, e.clientX, e.clientY);
      });

      if (!isSelf) {
        li.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeUserMiniProfile();
          openUserContextMenu(user, ch, e.clientX, e.clientY);
        });
      }

      const main = document.createElement('div');
      main.className = 'user-row-main';

      const uLeft = document.createElement('div');
      uLeft.className = 'user-left';

      const dot = document.createElement('span');
      dot.className = 'speaking-dot';
      dot.dataset.speakingDot = user.id;
      if (user.deafened || ch.isAfk) dot.classList.add('deafened');
      else if (user.muted || user.serverMuted || ch.mutedRoom) dot.classList.add('muted');
      else if (user.speaking) dot.classList.add('speaking');

      const nick = document.createElement('span');
      nick.className = 'user-nick';
      nick.textContent = user.nickname;

      uLeft.append(dot, nick);

      const roleBadge = createRoleBadgeEl(user.role, user.roleName, user.roleColor);
      if (roleBadge) {
        uLeft.appendChild(roleBadge);
      }

      if (isSelf) {
        const tag = document.createElement('span');
        tag.className = 'user-self-tag';
        tag.textContent = '(você)';
        uLeft.appendChild(tag);
      }

      const badges = document.createElement('div');
      badges.className = 'user-badges';

      if (user.screenShare?.active) {
        const liveBadge = document.createElement('button');
        liveBadge.type = 'button';
        liveBadge.className = 'user-live-badge';
        liveBadge.textContent = 'AO VIVO';
        liveBadge.title = isSelf
          ? `Você está transmitindo (${user.screenShare.resolution} • ${user.screenShare.fps} FPS)`
          : `Assistir transmissão de ${user.nickname} (${user.screenShare.resolution} • ${user.screenShare.fps} FPS)`;
        liveBadge.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (isSelf) {
            renderScreenStage();
            return;
          }
          if (!inMyChannel) {
            showToast(`Entre na sala #${ch.name} para assistir a live de ${user.nickname}.`);
            return;
          }
          startWatchingScreen(user.id);
        });
        badges.appendChild(liveBadge);
      }

      if (user.serverMuted) {
        const chip = document.createElement('span');
        chip.className = 'state-chip';
        chip.textContent = 'S-MUTE';
        chip.title = 'Mutado pelo administrador';
        badges.appendChild(chip);
      } else if (user.deafened) {
        const chip = document.createElement('span');
        chip.className = 'state-chip';
        chip.textContent = 'DEAF';
        badges.appendChild(chip);
      } else if (user.muted) {
        const chip = document.createElement('span');
        chip.className = 'state-chip';
        chip.textContent = 'MUTE';
        badges.appendChild(chip);
      }

      if (!isSelf) {
        const savedGain =
          prefs.volumesByNick[user.nickname] !== undefined
            ? prefs.volumesByNick[user.nickname]
            : audio.getPeerVolume(user.id);
        const pct = Math.round(savedGain * 100);

        if (pct === 0) {
          const muteChip = document.createElement('span');
          muteChip.className = 'local-vol-chip muted-local';
          muteChip.textContent = 'SILENC.';
          muteChip.title = 'Mutado localmente por você';
          badges.appendChild(muteChip);
        } else if (pct !== 100) {
          const volChip = document.createElement('span');
          volChip.className = 'local-vol-chip';
          volChip.textContent = `${pct}%`;
          volChip.title = `Volume individual: ${pct}%`;
          badges.appendChild(volChip);
        }

        if (inMyChannel) {
          const peerStats = rtc.getPeerStats(user.id);
          const rttChip = document.createElement('span');
          rttChip.dataset.rtcRtt = user.id;
          if (peerStats) {
            applyRttChip(rttChip, peerStats);
          } else {
            rttChip.className = 'peer-rtt-chip hidden';
          }
          badges.appendChild(rttChip);

          const rtcState = rtc.getPeerState(user.id) || 'connecting';
          const rtcDot = document.createElement('span');
          rtcDot.dataset.rtcDot = user.id;
          rtcDot.className = `rtc-dot ${rtcState === 'connected' ? 'connected' : rtcState === 'failed' ? 'failed' : ''}`;
          rtcDot.title = `WebRTC: ${rtcState}`;
          badges.appendChild(rtcDot);
        }
      }

      main.append(uLeft, badges);
      li.appendChild(main);
      ul.appendChild(li);
    }

    node.appendChild(ul);
  }

  return node;
}

function renderChannelTree() {
  el.onlineCount.textContent = `${state.serverState.totalUsers || 0} online`;
  const fragment = document.createDocumentFragment();

  if (state.connected && !state.activeServerId) {
    const emptyCard = document.createElement('div');
    emptyCard.className = 'no-server-card';
    const title = document.createElement('strong');
    title.textContent = 'Nenhum grupo conectado';
    const desc = document.createElement('p');
    desc.textContent = 'Clique no botão "+" na barra lateral esquerda para entrar em um servidor por convite ou criar o seu grupo.';
    const actions = document.createElement('div');
    actions.className = 'no-server-actions';

    const btnJoin = document.createElement('button');
    btnJoin.type = 'button';
    btnJoin.className = 'btn-primary btn-sm';
    btnJoin.textContent = '🔗 Entrar com Convite';
    btnJoin.addEventListener('click', () => openServersModal('join'));

    const btnCreate = document.createElement('button');
    btnCreate.type = 'button';
    btnCreate.className = 'btn-secondary btn-sm';
    btnCreate.textContent = '+ Criar meu Grupo';
    btnCreate.addEventListener('click', () => openServersModal('create'));

    actions.append(btnJoin, btnCreate);
    emptyCard.append(title, desc, actions);
    fragment.appendChild(emptyCard);
    el.channelTree.replaceChildren(fragment);
    return;
  }

  const all = state.serverState.channels || [];
  const categories = all.filter((c) => c.isCategory);
  const categoryIds = new Set(categories.map((c) => c.id));
  const rooms = all.filter((c) => !c.isCategory);

  const rootRooms = rooms.filter((r) => !r.parentId || !categoryIds.has(r.parentId));
  const childrenByCat = new Map();
  for (const cat of categories) childrenByCat.set(cat.id, []);
  for (const r of rooms) {
    if (r.parentId && childrenByCat.has(r.parentId)) {
      childrenByCat.get(r.parentId).push(r);
    }
  }

  // 1. Salas na raiz (ex: Lobby)
  for (const ch of rootRooms) {
    fragment.appendChild(createRoomNode(ch));
  }

  // 2. Categorias em estilo árvore com suas salas dentro + Drag & Drop completo
  const canManage = hasPerm('manageChannels');
  for (const cat of categories) {
    const group = document.createElement('div');
    const isCollapsed = state.collapsedCategories.has(cat.id);
    group.className = `category-group${isCollapsed ? ' collapsed' : ''}`;
    group.dataset.categoryId = cat.id;

    const header = document.createElement('div');
    header.className = `category-header${canManage ? ' draggable-category' : ''}`;
    header.title = canManage
      ? `${cat.description || cat.name} • Arraste para reordenar ou solte uma sala aqui`
      : cat.description || `${cat.name} (categoria de organização)`;

    if (canManage) {
      header.draggable = true;
      header.addEventListener('dragstart', (e) => {
        e.stopPropagation();
        state.draggingUser = null;
        state.draggingChannel = { id: cat.id, isCategory: true, parentId: null };
        group.classList.add('dragging-ch');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', `category:${cat.id}`);
        closeContextMenu();
      });
      header.addEventListener('dragend', () => {
        state.draggingChannel = null;
        clearChannelDragStyles();
      });

      header.addEventListener('dragover', (e) => {
        if (!state.draggingChannel) return;
        if (state.draggingChannel.isCategory && state.draggingChannel.id !== cat.id) {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'move';
          const rect = header.getBoundingClientRect();
          const isBefore = e.clientY < rect.top + rect.height / 2;
          group.classList.toggle('drop-before', isBefore);
          group.classList.toggle('drop-after', !isBefore);
          header.classList.remove('drop-into');
        } else if (!state.draggingChannel.isCategory) {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'move';
          header.classList.add('drop-into');
          group.classList.remove('drop-before', 'drop-after');
        }
      });

      header.addEventListener('dragleave', (e) => {
        if (!header.contains(e.relatedTarget)) {
          header.classList.remove('drop-into');
          group.classList.remove('drop-before', 'drop-after');
        }
      });

      header.addEventListener('drop', (e) => {
        if (!state.draggingChannel) return;
        e.preventDefault();
        e.stopPropagation();
        const dragged = state.draggingChannel;
        state.draggingChannel = null;
        const rect = header.getBoundingClientRect();
        const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        clearChannelDragStyles();

        if (dragged.isCategory && dragged.id !== cat.id) {
          sendChannelReorder({
            draggedId: dragged.id,
            draggedIsCategory: true,
            targetId: cat.id,
            position
          });
        } else if (!dragged.isCategory) {
          state.collapsedCategories.delete(cat.id);
          sendChannelReorder({
            draggedId: dragged.id,
            draggedIsCategory: false,
            targetParentId: cat.id,
            position: 'into'
          });
        }
      });
    }

    const hLeft = document.createElement('div');
    hLeft.className = 'category-header-left';

    const chevron = document.createElement('span');
    chevron.className = 'category-chevron';
    chevron.textContent = '▾';

    const title = document.createElement('span');
    title.className = 'category-title';
    title.textContent = cat.name;

    hLeft.append(chevron, title);
    header.appendChild(hLeft);

    if (canManage) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'category-add-btn';
      addBtn.textContent = '+';
      addBtn.title = `Criar sala dentro de ${cat.name}`;
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openNewChannelModal(cat.id);
      });
      header.appendChild(addBtn);
    }

    header.addEventListener('click', () => {
      if (state.collapsedCategories.has(cat.id)) {
        state.collapsedCategories.delete(cat.id);
      } else {
        state.collapsedCategories.add(cat.id);
      }
      renderChannelTree();
    });

    header.addEventListener('contextmenu', (e) => {
      if (!canManage) return;
      e.preventDefault();
      e.stopPropagation();
      openCategoryContextMenu(cat, e.clientX, e.clientY);
    });

    group.appendChild(header);

    const childrenWrap = document.createElement('div');
    childrenWrap.className = 'category-children';
    const childRooms = childrenByCat.get(cat.id) || [];
    if (childRooms.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'category-empty-hint';
      empty.textContent = 'Nenhuma sala ainda';
      childrenWrap.appendChild(empty);
    } else {
      for (const child of childRooms) {
        childrenWrap.appendChild(createRoomNode(child));
      }
    }

    group.appendChild(childrenWrap);
    fragment.appendChild(group);
  }

  // Zona rápida para soltar uma sala fora das categorias (raiz) durante arrasto
  if (canManage && categories.length > 0) {
    const rootDrop = document.createElement('div');
    rootDrop.id = 'root-drop-zone';
    rootDrop.className = 'root-drop-zone hidden';
    rootDrop.textContent = 'Solte aqui para tirar da categoria (raiz)';
    rootDrop.addEventListener('dragover', (e) => {
      if (!state.draggingChannel || state.draggingChannel.isCategory) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      rootDrop.classList.add('drop-into');
    });
    rootDrop.addEventListener('dragleave', () => {
      rootDrop.classList.remove('drop-into');
    });
    rootDrop.addEventListener('drop', (e) => {
      if (!state.draggingChannel || state.draggingChannel.isCategory) return;
      e.preventDefault();
      const dragged = state.draggingChannel;
      state.draggingChannel = null;
      clearChannelDragStyles();
      sendChannelReorder({
        draggedId: dragged.id,
        draggedIsCategory: false,
        targetParentId: null,
        position: 'into'
      });
    });
    fragment.appendChild(rootDrop);
  }

  el.channelTree.replaceChildren(fragment);
}

// Menu de Contexto (Botão Direito)
function positionContextMenu(x, y) {
  el.contextMenu.classList.remove('hidden');
  const rect = el.contextMenu.getBoundingClientRect();
  const maxX = window.innerWidth - rect.width - 10;
  const maxY = window.innerHeight - rect.height - 10;
  el.contextMenu.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
  el.contextMenu.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
}

function closeContextMenu() {
  el.contextMenu.classList.add('hidden');
  el.contextMenu.replaceChildren();
}

function setLocalUserVolume(user, gain) {
  audio.setPeerVolume(user.id, gain);
  prefs.volumesByNick[user.nickname] = gain;
  if (gain > 0) {
    prefs.lastNonZeroVolByNick[user.nickname] = gain;
  }
  savePrefs(prefs);
  renderChannelTree();
}

function closeUserMiniProfile() {
  state.miniProfileUserId = null;
  if (!el.userMiniProfile) return;
  el.userMiniProfile.classList.add('hidden');
  el.userMiniProfile.replaceChildren();
}

function positionMiniProfile(x, y) {
  if (!el.userMiniProfile) return;
  el.userMiniProfile.classList.remove('hidden');
  const rect = el.userMiniProfile.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 10);
  const maxY = Math.max(8, window.innerHeight - rect.height - 10);
  const targetX = x + 12 <= maxX ? x + 12 : Math.max(8, x - rect.width - 12);
  el.userMiniProfile.style.left = `${Math.max(8, Math.min(targetX, maxX))}px`;
  el.userMiniProfile.style.top = `${Math.max(8, Math.min(y - 24, maxY))}px`;
}

function openUserMiniProfile(user, channel, x, y) {
  if (!el.userMiniProfile || !user) return;
  closeContextMenu();

  const isSelf = user.id === state.userId;
  const inMyChannel = Boolean(channel && channel.id === state.currentChannelId);
  const tag = user.tag || (isSelf ? state.userTag : '') || '';
  const fullHandle = tag ? `${user.nickname}#${tag}` : user.nickname;
  state.miniProfileUserId = user.id;

  const frag = document.createDocumentFragment();

  // Banner colorido com a cor do cargo ou gradiente do Ricardinho Speak
  const banner = document.createElement('div');
  banner.className = 'mini-profile-banner';
  if (user.role === 'admin') {
    banner.style.background = 'linear-gradient(135deg, #d97706, #f59e0b)';
  } else if (user.roleColor && /^#[0-9a-fA-F]{6}$/.test(user.roleColor)) {
    banner.style.background = `linear-gradient(135deg, ${user.roleColor}, #1e293b)`;
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'mini-profile-close';
  closeBtn.setAttribute('aria-label', 'Fechar');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', closeUserMiniProfile);
  banner.appendChild(closeBtn);
  frag.appendChild(banner);

  // Avatar + ponto de status ao vivo
  const avatarRow = document.createElement('div');
  avatarRow.className = 'mini-profile-avatar-row';

  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'mini-profile-avatar-wrap';

  const avatar = document.createElement('div');
  avatar.className = 'mini-profile-avatar';
  avatar.textContent = (user.nickname || '?').charAt(0).toUpperCase();
  if (user.role === 'admin') {
    avatar.style.background = 'linear-gradient(135deg, #f59e0b, #ea580c)';
  } else if (user.roleColor && /^#[0-9a-fA-F]{6}$/.test(user.roleColor)) {
    avatar.style.background = `linear-gradient(135deg, ${user.roleColor}, #0ea5e9)`;
  }

  const statusDot = document.createElement('span');
  statusDot.className = 'mini-profile-status-dot';
  let statusText = 'Online na sala';
  if (user.screenShare?.active) {
    statusDot.classList.add('live');
    statusText = `Ao Vivo (${user.screenShare.resolution} • ${user.screenShare.fps} FPS)`;
  } else if (user.deafened || channel?.isAfk) {
    statusDot.classList.add('deafened');
    statusText = channel?.isAfk ? 'Ausente (AFK)' : 'Áudio silenciado';
  } else if (user.serverMuted) {
    statusDot.classList.add('muted');
    statusText = 'Mutado pelo administrador';
  } else if (user.muted || channel?.mutedRoom) {
    statusDot.classList.add('muted');
    statusText = 'Microfone mutado';
  } else if (user.speaking) {
    statusDot.classList.add('speaking');
    statusText = 'Falando agora';
  }

  avatarWrap.append(avatar, statusDot);
  avatarRow.appendChild(avatarWrap);

  if (isSelf) {
    const selfPill = document.createElement('span');
    selfPill.className = 'mono-badge';
    selfPill.textContent = 'Você';
    avatarRow.appendChild(selfPill);
  }
  frag.appendChild(avatarRow);

  // Corpo
  const body = document.createElement('div');
  body.className = 'mini-profile-body';

  // Identidade: Apelido + #0000 estilo Discord + botão copiar
  const identity = document.createElement('div');
  identity.className = 'mini-profile-identity';

  const nameRow = document.createElement('div');
  nameRow.className = 'mini-profile-name-row';

  const nickEl = document.createElement('span');
  nickEl.className = 'mini-profile-nick';
  nickEl.textContent = user.nickname;
  nameRow.appendChild(nickEl);

  if (tag) {
    const tagEl = document.createElement('span');
    tagEl.className = 'mini-profile-tag';
    tagEl.textContent = `#${tag}`;
    nameRow.appendChild(tagEl);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-profile-copy-btn';
    copyBtn.textContent = 'Copiar';
    copyBtn.title = `Copiar ${fullHandle}`;
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(fullHandle);
        showToast(`Copiado: ${fullHandle}`);
      } catch {
        showToast(fullHandle);
      }
    });
    nameRow.appendChild(copyBtn);
  }
  identity.appendChild(nameRow);

  const badgesRow = document.createElement('div');
  badgesRow.className = 'mini-profile-badges';
  const roleBadge = createRoleBadgeEl(user.role, user.roleName, user.roleColor);
  if (roleBadge) {
    badgesRow.appendChild(roleBadge);
  } else {
    const memberBadge = document.createElement('span');
    memberBadge.className = 'mono-badge';
    memberBadge.textContent = 'Membro';
    badgesRow.appendChild(memberBadge);
  }
  if (user.screenShare?.active) {
    const liveChip = document.createElement('span');
    liveChip.className = 'user-live-badge';
    liveChip.textContent = 'AO VIVO';
    badgesRow.appendChild(liveChip);
  }
  identity.appendChild(badgesRow);
  body.appendChild(identity);

  const div1 = document.createElement('div');
  div1.className = 'mini-profile-divider';
  body.appendChild(div1);

  // Informações (Status, Sala, Membro desde)
  const infoGrid = document.createElement('div');
  infoGrid.className = 'mini-profile-info-grid';

  const addInfoRow = (label, value) => {
    const r = document.createElement('div');
    r.className = 'mini-profile-info-row';
    const l = document.createElement('span');
    l.className = 'mini-profile-info-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'mini-profile-info-val';
    v.textContent = value;
    v.title = value;
    r.append(l, v);
    infoGrid.appendChild(r);
  };

  addInfoRow('Status', statusText);
  if (channel?.name) {
    addInfoRow('Sala atual', `# ${channel.name}`);
  }
  const memberSince = user.memberSince || (isSelf ? state.createdAt : null);
  if (memberSince) {
    addInfoRow(
      'Membro desde',
      new Date(memberSince).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' })
    );
  }
  body.appendChild(infoGrid);

  // Volume individual (apenas para outros usuários)
  if (!isSelf) {
    const currentGain =
      prefs.volumesByNick[user.nickname] !== undefined
        ? prefs.volumesByNick[user.nickname]
        : audio.getPeerVolume(user.id);
    const currentPct = Math.round(currentGain * 100);

    const volBox = document.createElement('div');
    volBox.className = 'mini-profile-volume';

    const volHead = document.createElement('div');
    volHead.className = 'row-between';
    const volLbl = document.createElement('span');
    volLbl.className = 'mini-profile-info-label';
    volLbl.textContent = 'Volume (só para você)';
    const volRight = document.createElement('div');
    volRight.className = 'row-gap';
    const volVal = document.createElement('span');
    volVal.className = 'mono-badge';
    volVal.textContent = currentPct === 0 ? 'Mudo' : `${currentPct}%`;
    const btnVolToggle = document.createElement('button');
    btnVolToggle.type = 'button';
    btnVolToggle.className = 'vol-toggle-btn';
    btnVolToggle.textContent = currentPct === 0 ? 'Ativar' : 'Mutar';
    volRight.append(volVal, btnVolToggle);
    volHead.append(volLbl, volRight);

    const volSlider = document.createElement('input');
    volSlider.type = 'range';
    volSlider.min = '0';
    volSlider.max = '200';
    volSlider.value = String(currentPct);
    volSlider.addEventListener('input', () => {
      const pct = Number(volSlider.value);
      volVal.textContent = pct === 0 ? 'Mudo' : `${pct}%`;
      btnVolToggle.textContent = pct === 0 ? 'Ativar' : 'Mutar';
      setLocalUserVolume(user, pct / 100);
    });

    btnVolToggle.addEventListener('click', () => {
      const cur = Number(volSlider.value);
      const nextPct = cur === 0 ? Math.round((prefs.lastNonZeroVolByNick[user.nickname] || 1) * 100) : 0;
      volSlider.value = String(nextPct);
      volVal.textContent = nextPct === 0 ? 'Mudo' : `${nextPct}%`;
      btnVolToggle.textContent = nextPct === 0 ? 'Ativar' : 'Mutar';
      setLocalUserVolume(user, nextPct / 100);
    });

    volBox.append(volHead, volSlider);
    body.appendChild(volBox);
  }

  // Ações rápidas
  const actions = document.createElement('div');
  actions.className = 'mini-profile-actions';

  if (isSelf) {
    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn-primary btn-sm';
    btnEdit.textContent = '✎ Editar meu perfil';
    btnEdit.addEventListener('click', () => {
      closeUserMiniProfile();
      populateProfileModal();
      openModal('modal-profile');
    });
    actions.appendChild(btnEdit);
  } else {
    if (user.screenShare?.active) {
      const btnWatch = document.createElement('button');
      btnWatch.type = 'button';
      btnWatch.className = 'btn-primary btn-sm';
      btnWatch.textContent = '📺 Assistir Live';
      btnWatch.addEventListener('click', () => {
        closeUserMiniProfile();
        if (!inMyChannel && channel?.name) {
          showToast(`Entre na sala #${channel.name} para assistir a live de ${user.nickname}.`);
          return;
        }
        startWatchingScreen(user.id);
      });
      actions.appendChild(btnWatch);
    }

    const canMod = canModerateTarget(state.role, user.role) && (hasPerm('serverMute') || hasPerm('moveUsers') || hasPerm('banUsers'));
    if (canMod) {
      const btnMore = document.createElement('button');
      btnMore.type = 'button';
      btnMore.className = 'btn-secondary btn-sm';
      btnMore.textContent = '⚙ Moderação';
      btnMore.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const rect = el.userMiniProfile.getBoundingClientRect();
        closeUserMiniProfile();
        openUserContextMenu(user, channel, rect.left, rect.top);
      });
      actions.appendChild(btnMore);
    }
  }

  if (actions.childNodes.length > 0) {
    body.appendChild(actions);
  }

  frag.appendChild(body);
  el.userMiniProfile.replaceChildren(frag);
  positionMiniProfile(x, y);
}

function openUserContextMenu(user, channel, x, y) {
  const frag = document.createDocumentFragment();

  const header = document.createElement('div');
  header.className = 'ctx-header';
  const title = document.createElement('span');
  title.className = 'ctx-title';
  title.textContent = user.tag ? `${user.nickname}#${user.tag}` : user.nickname;
  header.appendChild(title);

  const ctxRoleBadge = createRoleBadgeEl(user.role, user.roleName, user.roleColor);
  if (ctxRoleBadge) {
    header.appendChild(ctxRoleBadge);
  }
  frag.appendChild(header);

  const btnViewProfile = document.createElement('button');
  btnViewProfile.type = 'button';
  btnViewProfile.className = 'ctx-item';
  btnViewProfile.textContent = '👤 Ver perfil';
  btnViewProfile.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openUserMiniProfile(user, channel, x, y);
  });
  frag.appendChild(btnViewProfile);

  // Volume Individual (0%–200%)
  const currentGain =
    prefs.volumesByNick[user.nickname] !== undefined
      ? prefs.volumesByNick[user.nickname]
      : audio.getPeerVolume(user.id);
  const currentPct = Math.round(currentGain * 100);

  const volBox = document.createElement('div');
  volBox.className = 'ctx-volume-box';
  volBox.addEventListener('click', (e) => e.stopPropagation());

  const volRow = document.createElement('div');
  volRow.className = 'row-between';
  const volText = document.createElement('span');
  volText.className = 'muted-text';
  volText.textContent = 'Volume (só para você)';

  const volRight = document.createElement('div');
  volRight.className = 'row-gap';

  const volValue = document.createElement('span');
  volValue.className = 'mono-badge';
  volValue.textContent = currentPct === 0 ? 'Mudo' : `${currentPct}%`;

  const btnResetVol = document.createElement('button');
  btnResetVol.type = 'button';
  btnResetVol.className = 'vol-toggle-btn';
  btnResetVol.textContent = '100%';
  btnResetVol.title = 'Voltar volume para 100%';

  volRight.append(volValue, btnResetVol);
  volRow.append(volText, volRight);

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '200';
  slider.value = String(currentPct);
  slider.addEventListener('input', () => {
    const pct = Number(slider.value);
    const gain = pct / 100;
    volValue.textContent = pct === 0 ? 'Mudo' : `${pct}%`;
    setLocalUserVolume(user, gain);
  });

  btnResetVol.addEventListener('click', () => {
    slider.value = '100';
    volValue.textContent = '100%';
    setLocalUserVolume(user, 1);
  });

  const scaleRow = document.createElement('div');
  scaleRow.className = 'row-between muted-text';
  scaleRow.style.fontSize = '10px';
  const s0 = document.createElement('span');
  s0.textContent = 'Mudo';
  const s100 = document.createElement('span');
  s100.textContent = '100%';
  const s200 = document.createElement('span');
  s200.textContent = '+200% ganho';
  scaleRow.append(s0, s100, s200);

  volBox.append(volRow, slider, scaleRow);
  frag.appendChild(volBox);

  // Mutar localmente (só para você)
  const isLocallyMuted = currentPct === 0;
  const btnLocalMute = document.createElement('button');
  btnLocalMute.type = 'button';
  btnLocalMute.className = 'ctx-item';
  btnLocalMute.textContent = isLocallyMuted ? 'Desmutar para mim' : 'Mutar para mim';
  btnLocalMute.addEventListener('click', () => {
    if (isLocallyMuted) {
      const restore = prefs.lastNonZeroVolByNick[user.nickname] || 1;
      setLocalUserVolume(user, restore);
    } else {
      setLocalUserVolume(user, 0);
    }
    closeContextMenu();
  });
  frag.appendChild(btnLocalMute);

  // Opções de Moderação / Administração (hierarquia rígida + permissões granulares de moderador)
  const canMod = canModerateTarget(state.role, user.role);
  const canMove = canMod && hasPerm('moveUsers');
  const canSrvMute = canMod && hasPerm('serverMute');
  const canKick = canMod && hasPerm('banUsers');
  const canBan = canMod && hasPerm('banUsers');
  const canChangeRole = state.role === 'admin';

  if (canMove || canSrvMute || canKick || canBan || canChangeRole) {
    const div1 = document.createElement('div');
    div1.className = 'ctx-divider';
    frag.appendChild(div1);

    const secLabel = document.createElement('div');
    secLabel.className = 'ctx-section-label';
    secLabel.textContent = state.role === 'admin' ? 'Administração' : 'Moderação';
    frag.appendChild(secLabel);

    if (canMove) {
      if (channel.id !== state.currentChannelId && state.currentChannelId) {
        const btnPull = document.createElement('button');
        btnPull.type = 'button';
        btnPull.className = 'ctx-item';
        btnPull.textContent = 'Puxar para minha sala';
        btnPull.addEventListener('click', () => {
          sendWs({
            type: 'admin-action',
            action: 'move',
            targetUserId: user.id,
            targetChannelId: state.currentChannelId
          });
          closeContextMenu();
        });
        frag.appendChild(btnPull);
      }

      const targetRooms = (state.serverState.channels || []).filter(
        (c) => !c.isCategory && c.id !== channel.id
      );
      if (targetRooms.length > 0) {
        const catMap = new Map(
          (state.serverState.channels || []).filter((c) => c.isCategory).map((c) => [c.id, c.name])
        );
        const moveLabel = document.createElement('div');
        moveLabel.className = 'ctx-section-label';
        moveLabel.textContent = 'Mover para sala:';
        frag.appendChild(moveLabel);

        const moveList = document.createElement('div');
        moveList.className = 'ctx-move-list';
        for (const room of targetRooms) {
          const btnMove = document.createElement('button');
          btnMove.type = 'button';
          btnMove.className = 'ctx-item ctx-move-item';
          const catPrefix = room.parentId && catMap.has(room.parentId) ? `${catMap.get(room.parentId)} › ` : '';
          btnMove.textContent = `↳ ${catPrefix}${room.name}`;
          btnMove.addEventListener('click', () => {
            sendWs({
              type: 'admin-action',
              action: 'move',
              targetUserId: user.id,
              targetChannelId: room.id
            });
            closeContextMenu();
          });
          moveList.appendChild(btnMove);
        }
        frag.appendChild(moveList);
      }
    }

    if (canSrvMute) {
      const btnSrvMute = document.createElement('button');
      btnSrvMute.type = 'button';
      btnSrvMute.className = 'ctx-item';
      btnSrvMute.textContent = user.serverMuted ? 'Liberar microfone (Server)' : 'Mutar no servidor';
      btnSrvMute.addEventListener('click', () => {
        sendWs({
          type: 'admin-action',
          action: 'server-mute',
          targetUserId: user.id,
          value: !user.serverMuted
        });
        closeContextMenu();
      });
      frag.appendChild(btnSrvMute);
    }

    if (canChangeRole) {
      const roleLabel = document.createElement('div');
      roleLabel.className = 'ctx-section-label';
      roleLabel.textContent = 'Definir cargo:';
      frag.appendChild(roleLabel);

      const roleOptions = [
        { id: 'user', name: 'Usuário' },
        ...(state.serverRoles.length
          ? state.serverRoles.map((r) => ({ id: r.id, name: r.name }))
          : [{ id: 'mod', name: 'Moderador' }]),
        { id: 'admin', name: 'Admin' }
      ];

      for (const opt of roleOptions) {
        const isCurrent = user.role === opt.id;
        const btnRole = document.createElement('button');
        btnRole.type = 'button';
        btnRole.className = 'ctx-item';
        btnRole.textContent = isCurrent ? `✓ ${opt.name}` : opt.name;
        btnRole.disabled = isCurrent;
        btnRole.addEventListener('click', () => {
          sendWs({
            type: 'admin-action',
            action: 'set-role',
            targetUserId: user.id,
            value: opt.id
          });
          closeContextMenu();
        });
        frag.appendChild(btnRole);
      }
    }

    if (canKick || canBan) {
      const div2 = document.createElement('div');
      div2.className = 'ctx-divider';
      frag.appendChild(div2);
    }

    if (canKick) {
      const btnKick = document.createElement('button');
      btnKick.type = 'button';
      btnKick.className = 'ctx-item danger';
      btnKick.textContent = 'Kickar do servidor';
      btnKick.addEventListener('click', () => {
        sendWs({
          type: 'admin-action',
          action: 'kick',
          targetUserId: user.id,
          reason: state.role === 'admin' ? 'Removido pelo administrador' : 'Removido pelo moderador'
        });
        closeContextMenu();
      });
      frag.appendChild(btnKick);
    }

    if (canBan) {
      const btnBan = document.createElement('button');
      btnBan.type = 'button';
      btnBan.className = 'ctx-item danger';
      btnBan.textContent = 'Banir do servidor (IP)';
      btnBan.addEventListener('click', () => {
        sendWs({
          type: 'admin-action',
          action: 'ban',
          targetUserId: user.id,
          reason: state.role === 'admin' ? 'Banido pelo administrador' : 'Banido pelo moderador'
        });
        showToast(`${user.nickname} foi banido do servidor.`);
        closeContextMenu();
      });
      frag.appendChild(btnBan);
    }
  }

  el.contextMenu.replaceChildren(frag);
  positionContextMenu(x, y);
}

function openCategoryContextMenu(category, x, y) {
  const frag = document.createDocumentFragment();

  const header = document.createElement('div');
  header.className = 'ctx-header';
  const title = document.createElement('span');
  title.className = 'ctx-title';
  title.textContent = `📁 ${category.name}`;
  header.appendChild(title);
  frag.appendChild(header);

  const btnAddRoom = document.createElement('button');
  btnAddRoom.type = 'button';
  btnAddRoom.className = 'ctx-item';
  btnAddRoom.textContent = '+ Nova sala nesta categoria';
  btnAddRoom.addEventListener('click', () => {
    closeContextMenu();
    openNewChannelModal(category.id);
  });
  frag.appendChild(btnAddRoom);

  const btnRename = document.createElement('button');
  btnRename.type = 'button';
  btnRename.className = 'ctx-item';
  btnRename.textContent = 'Renomear categoria';
  btnRename.addEventListener('click', () => {
    closeContextMenu();
    openCategoryModal(category);
  });
  frag.appendChild(btnRename);

  const div = document.createElement('div');
  div.className = 'ctx-divider';
  frag.appendChild(div);

  const btnDel = document.createElement('button');
  btnDel.type = 'button';
  btnDel.className = 'ctx-item danger';
  btnDel.textContent = 'Remover categoria';
  btnDel.addEventListener('click', () => {
    sendWs({ type: 'admin-action', action: 'delete-channel', targetChannelId: category.id });
    closeContextMenu();
  });
  frag.appendChild(btnDel);

  el.contextMenu.replaceChildren(frag);
  positionContextMenu(x, y);
}

function openChannelContextMenu(channel, x, y) {
  const frag = document.createDocumentFragment();

  const header = document.createElement('div');
  header.className = 'ctx-header';
  const title = document.createElement('span');
  title.className = 'ctx-title';
  title.textContent = `# ${channel.name}`;
  header.appendChild(title);
  frag.appendChild(header);

  if (channel.id !== state.currentChannelId) {
    const btnJoin = document.createElement('button');
    btnJoin.type = 'button';
    btnJoin.className = 'ctx-item';
    btnJoin.textContent = 'Entrar na sala';
    btnJoin.addEventListener('click', () => {
      handleChannelClick(channel);
      closeContextMenu();
    });
    frag.appendChild(btnJoin);
  }

  const btnLink = document.createElement('button');
  btnLink.type = 'button';
  btnLink.className = 'ctx-item';
  btnLink.textContent = 'Copiar convite (abre no App)';
  btnLink.addEventListener('click', async () => {
    const url = getChannelShareUrl(channel.id);
    try {
      await navigator.clipboard.writeText(url);
      showToast(`Convite de #${channel.name} copiado!`);
    } catch {
      showToast(url);
    }
    closeContextMenu();
  });
  frag.appendChild(btnLink);

  const btnProto = document.createElement('button');
  btnProto.type = 'button';
  btnProto.className = 'ctx-item';
  btnProto.textContent = 'Copiar link openspeak://';
  btnProto.addEventListener('click', async () => {
    const url = getProtocolInviteUrl(channel.id);
    try {
      await navigator.clipboard.writeText(url);
      showToast(`Link openspeak:// de #${channel.name} copiado!`);
    } catch {
      showToast(url);
    }
    closeContextMenu();
  });
  frag.appendChild(btnProto);

  if (hasPerm('manageChannels')) {
    const divEdit = document.createElement('div');
    divEdit.className = 'ctx-divider';
    frag.appendChild(divEdit);

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'ctx-item';
    btnEdit.textContent = '⚙ Editar configurações da sala';
    btnEdit.addEventListener('click', () => {
      closeContextMenu();
      openEditChannelModal(channel);
    });
    frag.appendChild(btnEdit);
  }

  const categories = (state.serverState.channels || []).filter((c) => c.isCategory);
  if (hasPerm('manageChannels') && categories.length > 0 && channel.id !== 'lobby') {
    const divCat = document.createElement('div');
    divCat.className = 'ctx-divider';
    frag.appendChild(divCat);

    const catLabel = document.createElement('div');
    catLabel.className = 'ctx-section-label';
    catLabel.textContent = 'Mover sala para categoria:';
    frag.appendChild(catLabel);

    const moveList = document.createElement('div');
    moveList.className = 'ctx-move-list';

    if (channel.parentId) {
      const btnRoot = document.createElement('button');
      btnRoot.type = 'button';
      btnRoot.className = 'ctx-item ctx-move-item';
      btnRoot.textContent = '↳ Raiz (sem categoria)';
      btnRoot.addEventListener('click', () => {
        sendWs({ type: 'admin-action', action: 'move-channel', targetChannelId: channel.id, parentId: '' });
        closeContextMenu();
      });
      moveList.appendChild(btnRoot);
    }

    for (const cat of categories) {
      if (cat.id === channel.parentId) continue;
      const btnCat = document.createElement('button');
      btnCat.type = 'button';
      btnCat.className = 'ctx-item ctx-move-item';
      btnCat.textContent = `↳ 📁 ${cat.name}`;
      btnCat.addEventListener('click', () => {
        sendWs({ type: 'admin-action', action: 'move-channel', targetChannelId: channel.id, parentId: cat.id });
        closeContextMenu();
      });
      moveList.appendChild(btnCat);
    }
    frag.appendChild(moveList);
  }

  const canDeleteChannel = channel.id !== 'lobby' && !channel.isAfk && hasPerm('manageChannels');

  if (canDeleteChannel) {
    const div = document.createElement('div');
    div.className = 'ctx-divider';
    frag.appendChild(div);

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'ctx-item danger';
    btnDel.textContent = 'Remover sala';
    btnDel.addEventListener('click', () => {
      sendWs({ type: 'admin-action', action: 'delete-channel', targetChannelId: channel.id });
      closeContextMenu();
    });
    frag.appendChild(btnDel);
  }

  el.contextMenu.replaceChildren(frag);
  positionContextMenu(x, y);
}

function renderAccountsList() {
  el.accountsList.replaceChildren();
  const query = (state.accountSearch || '').trim().toLowerCase();
  const filtered = query
    ? state.accounts.filter(
        (a) =>
          a.username.toLowerCase().includes(query) ||
          String(a.nickname || '').toLowerCase().includes(query) ||
          String(a.tag || '').includes(query.replace(/^#/, ''))
      )
    : state.accounts;

  if (!filtered.length) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = query ? 'Nenhuma conta encontrada para este filtro.' : 'Nenhuma conta cadastrada.';
    el.accountsList.appendChild(empty);
    return;
  }

  const onlineUsernames = new Set(
    state.serverState.channels.flatMap((c) => c.users.map((u) => String(u.username || u.nickname).toLowerCase()))
  );

  for (const acc of filtered) {
    const isSelfAcc = acc.username.toLowerCase() === String(state.username || '').toLowerCase();
    const isOnline = onlineUsernames.has(acc.username.toLowerCase());

    const row = document.createElement('div');
    row.className = 'account-row-wrap';

    const top = document.createElement('div');
    top.className = 'account-row-top';

    const info = document.createElement('div');
    info.className = 'ban-info';

    const titleLine = document.createElement('div');
    titleLine.className = 'row-gap';

    const statusDot = document.createElement('span');
    statusDot.className = `speaking-dot ${isOnline ? 'speaking' : ''}`;
    statusDot.title = isOnline ? 'Online agora' : 'Offline';

    const displayAccNick = acc.nickname || acc.username;
    const nameEl = document.createElement('strong');
    nameEl.textContent = acc.tag ? `${displayAccNick}#${acc.tag}` : displayAccNick;
    titleLine.append(statusDot, nameEl);

    if (displayAccNick.toLowerCase() !== acc.username.toLowerCase() || acc.tag) {
      const loginTag = document.createElement('span');
      loginTag.className = 'muted-text';
      loginTag.style.fontSize = '11px';
      loginTag.textContent = `(@${acc.username})`;
      titleLine.appendChild(loginTag);
    }

    const accRoleBadge = createRoleBadgeEl(acc.role, acc.roleName, acc.roleColor);
    if (accRoleBadge) {
      titleLine.appendChild(accRoleBadge);
    }

    if (isSelfAcc) {
      const s = document.createElement('span');
      s.className = 'user-self-tag';
      s.textContent = '(você)';
      titleLine.appendChild(s);
    }

    const sub = document.createElement('span');
    sub.className = 'muted-text';
    sub.textContent = acc.createdAt
      ? `${isOnline ? 'Online' : 'Offline'} • Criada em ${new Date(acc.createdAt).toLocaleDateString('pt-BR')}`
      : isOnline
        ? 'Online'
        : 'Offline';

    info.append(titleLine, sub);

    const controls = document.createElement('div');
    controls.className = 'account-controls';

    const select = document.createElement('select');
    select.disabled = isSelfAcc;
    const roleChoices = [
      ['user', 'Usuário'],
      ...(state.serverRoles.length
        ? state.serverRoles.map((r) => [r.id, r.name])
        : [['mod', 'Moderador']]),
      ['admin', 'Admin']
    ];
    for (const [val, label] of roleChoices) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (acc.role === val) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      sendWs({
        type: 'admin-action',
        action: 'set-role',
        username: acc.username,
        value: select.value
      });
      showToast(`Cargo de ${acc.username} atualizado.`);
    });
    controls.appendChild(select);

    if (acc.role && acc.role !== 'user' && acc.role !== 'admin') {
      const btnPerms = document.createElement('button');
      btnPerms.type = 'button';
      btnPerms.className = 'btn-secondary btn-sm';
      btnPerms.textContent = 'Permissões';
      btnPerms.title = `Personalizar permissões individuais de ${acc.username}`;
      btnPerms.addEventListener('click', () => {
        state.editingPermsTarget = state.editingPermsTarget === acc.username ? null : acc.username;
        state.resetPasswordTarget = null;
        renderAccountsList();
      });
      controls.appendChild(btnPerms);
    }

    const canManageGlobalDb = state.adminModalMode === 'app' && state.isGlobalAdmin && state.activeServerId === 'main';

    if (canManageGlobalDb) {
      const btnPass = document.createElement('button');
      btnPass.type = 'button';
      btnPass.className = 'btn-secondary btn-sm';
      btnPass.textContent = 'Senha';
      btnPass.title = `Redefinir senha de ${acc.username}`;
      btnPass.addEventListener('click', () => {
        state.resetPasswordTarget = state.resetPasswordTarget === acc.username ? null : acc.username;
        state.editingPermsTarget = null;
        renderAccountsList();
      });
      controls.appendChild(btnPass);

      if (!isSelfAcc) {
        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'btn-danger-sm';
        btnDel.textContent = 'Remover';
        btnDel.addEventListener('click', () => {
          sendWs({
            type: 'admin-action',
            action: 'delete-account',
            username: acc.username
          });
          showToast(`Conta ${acc.username} removida.`);
        });
        controls.appendChild(btnDel);
      }
    }

    top.append(info, controls);
    row.appendChild(top);

    if (acc.role && acc.role !== 'user' && acc.role !== 'admin' && state.editingPermsTarget === acc.username) {
      const permsBox = document.createElement('form');
      permsBox.className = 'mod-perms-box';

      const grid = document.createElement('div');
      grid.className = 'mod-perms-grid';
      const checks = {};

      for (const [key, label] of MOD_PERMISSION_LABELS) {
        const lbl = document.createElement('label');
        lbl.className = 'checkbox-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(acc.permissions?.[key]);
        checks[key] = cb;
        const txt = document.createElement('span');
        txt.textContent = label;
        lbl.append(cb, txt);
        grid.appendChild(lbl);
      }

      const actionsRow = document.createElement('div');
      actionsRow.className = 'row-between';
      const note = document.createElement('span');
      note.className = 'hint-text';
      note.textContent = 'Moderadores nunca têm poder sobre Admins ou outros Moderadores.';
      const btnSavePerms = document.createElement('button');
      btnSavePerms.type = 'submit';
      btnSavePerms.className = 'btn-primary btn-sm';
      btnSavePerms.textContent = 'Salvar permissões';
      actionsRow.append(note, btnSavePerms);

      permsBox.addEventListener('submit', (e) => {
        e.preventDefault();
        const nextPerms = {};
        for (const [key] of MOD_PERMISSION_LABELS) {
          nextPerms[key] = Boolean(checks[key].checked);
        }
        sendWs({
          type: 'admin-action',
          action: 'set-permissions',
          username: acc.username,
          permissions: nextPerms
        });
        state.editingPermsTarget = null;
        renderAccountsList();
      });

      permsBox.append(grid, actionsRow);
      row.appendChild(permsBox);
    }

    if (state.resetPasswordTarget === acc.username) {
      const resetRow = document.createElement('form');
      resetRow.className = 'admin-reset-row';

      const newPassInput = document.createElement('input');
      newPassInput.type = 'password';
      newPassInput.minLength = 4;
      newPassInput.maxLength = 64;
      newPassInput.required = true;
      newPassInput.placeholder = `Nova senha para ${acc.username}`;

      const btnSavePass = document.createElement('button');
      btnSavePass.type = 'submit';
      btnSavePass.className = 'btn-primary btn-sm';
      btnSavePass.textContent = 'Salvar';

      resetRow.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!newPassInput.value) return;
        sendWs({
          type: 'admin-action',
          action: 'reset-password',
          username: acc.username,
          newPassword: newPassInput.value
        });
        state.resetPasswordTarget = null;
        renderAccountsList();
      });

      resetRow.append(newPassInput, btnSavePass);
      row.appendChild(resetRow);
    }

    el.accountsList.appendChild(row);
  }
}

function renderRolesList() {
  if (!el.rolesList) return;
  el.rolesList.replaceChildren();

  const roles = state.serverRoles.length
    ? state.serverRoles
    : [
        {
          id: 'mod',
          name: 'Moderador',
          color: '#38bdf8',
          isSystem: true,
          permissions: {
            manageChannels: false,
            moveUsers: true,
            serverMute: true,
            banUsers: false,
            deleteMessages: true
          }
        }
      ];

  const PALETTE = ['#38bdf8', '#a855f7', '#22c55e', '#f59e0b', '#f97316', '#ec4899', '#ef4444'];

  for (const role of roles) {
    const card = document.createElement('form');
    card.className = 'role-card';

    const header = document.createElement('div');
    header.className = 'role-card-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'role-card-title';

    const dot = document.createElement('span');
    dot.className = 'role-color-dot';
    dot.style.background = role.color || '#38bdf8';
    titleWrap.appendChild(dot);

    const badge = createRoleBadgeEl(role.id, role.name, role.color);
    if (badge) titleWrap.appendChild(badge);

    if (role.isSystem || role.id === 'mod') {
      const sysTag = document.createElement('span');
      sysTag.className = 'muted-text';
      sysTag.style.fontSize = '11px';
      sysTag.textContent = 'Cargo pré-existente do grupo';
      titleWrap.appendChild(sysTag);
    }

    const headerActions = document.createElement('div');
    headerActions.className = 'row-gap';

    let selectedColor = role.color || '#38bdf8';
    const swatches = document.createElement('div');
    swatches.className = 'role-color-swatches';
    for (const c of PALETTE) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = `color-swatch${c.toLowerCase() === selectedColor.toLowerCase() ? ' active' : ''}`;
      sw.style.background = c;
      sw.title = 'Mudar cor do cargo';
      sw.addEventListener('click', () => {
        selectedColor = c;
        dot.style.background = c;
        if (badge) {
          badge.style.color = c;
          badge.style.borderColor = `${c}66`;
          badge.style.background = `${c}22`;
        }
        swatches.querySelectorAll('.color-swatch').forEach((b) => b.classList.toggle('active', b === sw));
      });
      swatches.appendChild(sw);
    }
    headerActions.appendChild(swatches);

    if (!role.isSystem && role.id !== 'mod') {
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn-danger-sm';
      btnDel.textContent = 'Excluir';
      btnDel.addEventListener('click', () => {
        if (window.confirm(`Excluir o cargo "${role.name}"? Os membros com este cargo voltarão a ser Usuário Comum.`)) {
          sendWs({ type: 'admin-action', action: 'delete-role', roleId: role.id });
        }
      });
      headerActions.appendChild(btnDel);
    }

    header.append(titleWrap, headerActions);

    const grid = document.createElement('div');
    grid.className = 'mod-perms-grid';
    const checks = {};

    for (const [key, label] of MOD_PERMISSION_LABELS) {
      const lbl = document.createElement('label');
      lbl.className = 'checkbox-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(role.permissions?.[key]);
      checks[key] = cb;
      const txt = document.createElement('span');
      txt.textContent = label;
      lbl.append(cb, txt);
      grid.appendChild(lbl);
    }

    const footer = document.createElement('div');
    footer.className = 'row-between';

    const hint = document.createElement('span');
    hint.className = 'hint-text';
    hint.textContent = 'As alterações aplicam em tempo real para todos com este cargo.';

    const btnSave = document.createElement('button');
    btnSave.type = 'submit';
    btnSave.className = 'btn-primary btn-sm';
    btnSave.textContent = 'Salvar permissões';

    footer.append(hint, btnSave);

    card.addEventListener('submit', (e) => {
      e.preventDefault();
      const nextPerms = {};
      for (const [key] of MOD_PERMISSION_LABELS) {
        nextPerms[key] = Boolean(checks[key].checked);
      }
      sendWs({
        type: 'admin-action',
        action: 'update-role',
        roleId: role.id,
        color: selectedColor,
        permissions: nextPerms
      });
    });

    card.append(header, grid, footer);
    el.rolesList.appendChild(card);
  }
}

function renderBansList() {
  el.bansList.replaceChildren();
  if (!state.bans.length) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = 'Nenhum usuário banido neste servidor.';
    el.bansList.appendChild(empty);
    return;
  }

  for (const ban of state.bans) {
    const row = document.createElement('div');
    row.className = 'ban-row';

    const info = document.createElement('div');
    info.className = 'ban-info';
    const title = document.createElement('strong');
    title.textContent = `${ban.nickname} (${ban.ip})`;
    const sub = document.createElement('span');
    sub.className = 'muted-text';
    sub.textContent = `${ban.reason} • por ${ban.by}`;
    info.append(title, sub);

    const btnUnban = document.createElement('button');
    btnUnban.type = 'button';
    btnUnban.className = 'btn-secondary btn-sm';
    btnUnban.textContent = 'Desbanir';
    btnUnban.addEventListener('click', () => {
      sendWs({ type: 'admin-action', action: 'unban', ip: ban.ip });
      showToast(`${ban.nickname} desbanido.`);
    });

    row.append(info, btnUnban);
    el.bansList.appendChild(row);
  }
}

function renderAllServersList() {
  if (!el.allServersList) return;
  el.allServersList.replaceChildren();
  const query = (state.serverDbSearch || '').trim().toLowerCase();
  const filtered = query
    ? state.allServers.filter(
        (s) =>
          s.name.toLowerCase().includes(query) ||
          String(s.ownerUsername || '').toLowerCase().includes(query) ||
          String(s.inviteCode || '').toLowerCase().includes(query)
      )
    : state.allServers;

  if (!filtered.length) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = query ? 'Nenhum servidor encontrado para este filtro.' : 'Nenhum servidor criado no banco de dados.';
    el.allServersList.appendChild(empty);
    return;
  }

  for (const srv of filtered) {
    const row = document.createElement('div');
    row.className = 'account-row-wrap';

    const top = document.createElement('div');
    top.className = 'account-row-top';

    const info = document.createElement('div');
    info.className = 'ban-info';

    const titleLine = document.createElement('div');
    titleLine.className = 'row-gap';

    const nameEl = document.createElement('strong');
    nameEl.textContent = srv.name;
    titleLine.appendChild(nameEl);

    if (srv.isMain) {
      const badge = document.createElement('span');
      badge.className = 'admin-badge';
      badge.textContent = 'PRINCIPAL';
      titleLine.appendChild(badge);
    }

    const sub = document.createElement('span');
    sub.className = 'muted-text';
    const createdStr = srv.createdAt ? new Date(srv.createdAt).toLocaleDateString('pt-BR') : '-';
    sub.textContent = `Dono: ${srv.ownerUsername} • ${srv.memberCount} membros (${srv.onlineCount} online) • ${srv.channelCount} salas • Código: ${srv.inviteCode} • ${createdStr}`;

    info.append(titleLine, sub);

    const controls = document.createElement('div');
    controls.className = 'account-controls';

    const btnEnter = document.createElement('button');
    btnEnter.type = 'button';
    btnEnter.className = 'btn-secondary btn-sm';
    btnEnter.textContent = srv.id === state.activeServerId ? 'Atual' : 'Entrar';
    btnEnter.disabled = srv.id === state.activeServerId;
    btnEnter.addEventListener('click', () => {
      sendWs({ type: 'admin-action', action: 'inspect-server', serverId: srv.id });
      closeModal('modal-bans');
    });
    controls.appendChild(btnEnter);

    const btnInvite = document.createElement('button');
    btnInvite.type = 'button';
    btnInvite.className = 'btn-secondary btn-sm';
    btnInvite.textContent = 'Convite';
    btnInvite.addEventListener('click', async () => {
      const link = getServerInviteUrl(srv.inviteCode);
      try {
        await navigator.clipboard.writeText(link);
        showToast(`Convite de "${srv.name}" copiado!`);
      } catch {
        showToast(link);
      }
    });
    controls.appendChild(btnInvite);

    if (!srv.isMain) {
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn-danger-sm';
      btnDel.textContent = 'Excluir';
      btnDel.addEventListener('click', () => {
        if (window.confirm(`Excluir o servidor "${srv.name}" (dono: ${srv.ownerUsername}) do banco de dados? Ele sumirá imediatamente para todos.`)) {
          sendWs({ type: 'delete-server', serverId: srv.id });
        }
      });
      controls.appendChild(btnDel);
    }

    top.append(info, controls);
    row.appendChild(top);
    el.allServersList.appendChild(row);
  }
}

document.addEventListener('click', (e) => {
  if (!el.contextMenu.classList.contains('hidden') && !el.contextMenu.contains(e.target)) {
    closeContextMenu();
  }
  if (
    el.userMiniProfile &&
    !el.userMiniProfile.classList.contains('hidden') &&
    !el.userMiniProfile.contains(e.target)
  ) {
    closeUserMiniProfile();
  }
});
window.addEventListener('resize', () => {
  closeContextMenu();
  closeUserMiniProfile();
});
el.channelTree.addEventListener('scroll', () => {
  closeContextMenu();
  closeUserMiniProfile();
});

function renderActiveChannelHeader() {
  if (!state.currentChannelId) {
    if (state.connected && !state.activeServerId) {
      el.activeChannelName.textContent = 'Bem-vindo ao Ricardinho Speak!';
      el.activeChannelDesc.textContent = 'Clique no botão "+" na barra lateral esquerda para entrar em um servidor com convite ou criar o seu grupo.';
      el.activeChannelPeers.textContent = 'Sem grupo';
      el.chatInput.placeholder = 'Entre em um grupo e selecione uma sala para conversar...';
    } else {
      el.activeChannelName.textContent = 'Nenhuma sala conectada';
      el.activeChannelDesc.textContent = 'Clique em uma sala à esquerda para entrar na chamada de voz.';
      el.activeChannelPeers.textContent = 'Fora de sala';
      el.chatInput.placeholder = 'Entre em uma sala à esquerda para enviar mensagens...';
    }
    return;
  }

  const ch = findChannelById(state.currentChannelId);
  if (!ch) {
    const srvPrefix = state.voiceServerName ? ` (${state.voiceServerName})` : '';
    const chName = state.voiceChannelName || state.currentChannelId;
    el.activeChannelName.textContent = `# ${chName}${srvPrefix}`;
    el.activeChannelDesc.textContent = 'Você está em chamada de voz em outro grupo. Clique em uma sala à esquerda para trocar.';
    el.activeChannelPeers.textContent = 'Em chamada';
    el.chatInput.placeholder = `Enviar mensagem em #${chName}...`;
    return;
  }
  el.activeChannelName.textContent = ch.isAfk
    ? `# ${ch.name} (AFK)`
    : ch.mutedRoom
      ? `# ${ch.name} (Mutada)`
      : `# ${ch.name}`;
  const baseDesc = ch.description || 'Canal de voz em tempo real.';
  el.activeChannelDesc.textContent = ch.isAfk
    ? `${baseDesc} • Microfone e áudio bloqueados nesta sala.`
    : ch.mutedRoom
      ? `${baseDesc} • Microfone bloqueado nesta sala.`
      : baseDesc;
  el.activeChannelPeers.textContent = `${ch.userCount} na sala`;
  el.chatInput.placeholder = `Enviar mensagem em #${ch.name}...`;
}

function renderChatHistory(messages) {
  el.chatMessages.replaceChildren();
  for (const m of messages) {
    appendChatMessage(m);
  }
}

const MAX_CHAT_DOM_NODES = 200;

function trimChatDom() {
  while (el.chatMessages && el.chatMessages.childElementCount > MAX_CHAT_DOM_NODES) {
    el.chatMessages.firstElementChild?.remove();
  }
}

function appendSystemMessage(text) {
  const div = document.createElement('div');
  div.className = 'chat-system';
  div.textContent = `[${formatTime(Date.now())}] ${text}`;
  el.chatMessages.appendChild(div);
  trimChatDom();
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
}

function appendLinkifiedText(container, text) {
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  let lastIndex = 0;
  let match;

  while ((match = urlRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const a = document.createElement('a');
    a.href = match[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = match[0];
    container.appendChild(a);
    lastIndex = urlRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function syncChatDeleteButtons() {
  const canDel = hasPerm('deleteMessages');
  el.chatMessages.querySelectorAll('.chat-del-btn').forEach((btn) => {
    btn.classList.toggle('hidden', !canDel);
  });
}

function appendChatMessage(message) {
  const wrap = document.createElement('div');
  wrap.className = 'chat-msg';
  if (message.id) wrap.dataset.messageId = message.id;

  const head = document.createElement('div');
  head.className = 'chat-msg-head';

  const author = document.createElement('span');
  author.className = `chat-author ${message.userId === state.userId ? 'self' : ''}`;
  author.textContent = message.nickname;
  author.title = 'Duplo clique para ver perfil';
  author.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    let foundUser = null;
    let foundChannel = null;
    for (const ch of state.serverState.channels || []) {
      const u = (ch.users || []).find((item) => item.id === message.userId);
      if (u) {
        foundUser = u;
        foundChannel = ch;
        break;
      }
    }
    if (foundUser) {
      openUserMiniProfile(foundUser, foundChannel, e.clientX, e.clientY);
    } else {
      openUserMiniProfile(
        { id: message.userId, nickname: message.nickname, role: 'user' },
        findChannelById(message.channelId || state.currentChannelId),
        e.clientX,
        e.clientY
      );
    }
  });

  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = formatTime(message.timestamp);

  head.append(author, time);

  if (message.id) {
    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = `chat-del-btn${hasPerm('deleteMessages') ? '' : ' hidden'}`;
    btnDel.textContent = '🗑';
    btnDel.title = 'Excluir mensagem';
    btnDel.addEventListener('click', () => {
      sendWs({
        type: 'admin-action',
        action: 'delete-message',
        channelId: message.channelId || state.currentChannelId,
        messageId: message.id
      });
    });
    head.appendChild(btnDel);
  }

  wrap.appendChild(head);

  if (message.text) {
    const body = document.createElement('div');
    body.className = 'chat-body';
    appendLinkifiedText(body, message.text);
    wrap.appendChild(body);
  }

  if (message.attachment && message.attachment.url) {
    const att = message.attachment;
    const origin =
      state.serverOrigin ||
      (/^https?:$/i.test(window.location.protocol) ? window.location.origin : '');
    const fullUrl = att.url.startsWith('http') ? att.url : `${origin}${att.url}`;

    const attWrap = document.createElement('div');
    attWrap.className = 'chat-attachment';

    if (att.kind === 'video') {
      const video = document.createElement('video');
      video.className = 'chat-media-video';
      video.src = fullUrl;
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      attWrap.appendChild(video);
    } else {
      const img = document.createElement('img');
      img.className = 'chat-media-img';
      img.src = fullUrl;
      img.alt = att.filename || 'Imagem enviada no chat';
      img.loading = 'lazy';
      img.addEventListener('click', () => {
        if (el.mediaViewerImg) {
          el.mediaViewerImg.src = fullUrl;
          el.mediaViewerCaption.textContent = `${att.filename || 'Imagem'} • ${formatFileSize(att.size)} • Temporário (expira em 24h)`;
          openModal('modal-media-viewer');
        }
      });
      attWrap.appendChild(img);
    }

    const meta = document.createElement('div');
    meta.className = 'chat-media-meta';
    meta.textContent = `${att.filename || 'Mídia'} • ${formatFileSize(att.size)} • Expira em 24h`;
    attWrap.appendChild(meta);

    wrap.appendChild(attWrap);
  }

  el.chatMessages.appendChild(wrap);
  trimChatDom();
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
}

// Ações de Canal e Controles de Voz
function handleChannelClick(channel) {
  if (!state.connected) return;
  if (!channel || channel.isCategory) return;
  if (channel.id === state.currentChannelId) return;

  if (channel.hasPassword) {
    state.pendingPasswordChannel = channel;
    el.passwordModalTitle.textContent = `Entrar em #${channel.name}`;
    el.inputJoinPassword.value = '';
    el.passwordError.classList.add('hidden');
    openModal('modal-password');
    el.inputJoinPassword.focus();
  } else {
    sendWs({ type: 'join-channel', channelId: channel.id });
  }
}

function toggleMute() {
  if (audio.channelAfk) {
    audio.playCue('alert', false, true);
    showToast('Microfone bloqueado: você está na sala AFK. Troque de sala para falar.', true);
    return;
  }
  if (audio.channelMuted) {
    audio.playCue('alert');
    showToast('Microfone bloqueado: esta é uma sala mutada.', true);
    return;
  }
  if (audio.serverMuted) {
    audio.playCue('alert');
    showToast('Microfone mutado pelo administrador do servidor.', true);
    return;
  }
  const nextMuted = !audio.muted;
  audio.setMuted(nextMuted);
  audio.notify(nextMuted ? 'mute' : 'unmute');
  syncVoiceButtons();
  sendWs({ type: 'user-state', muted: nextMuted });
}

function toggleDeafen() {
  if (audio.channelAfk) {
    audio.playCue('alert', false, true);
    showToast('Áudio bloqueado: você está na sala AFK. Troque de sala para voltar a ouvir.', true);
    return;
  }
  const nextDeaf = !audio.deafened;
  audio.setDeafened(nextDeaf);
  audio.notify(nextDeaf ? 'deafen' : 'undeafen');
  syncVoiceButtons();
  sendWs({ type: 'user-state', deafened: nextDeaf });
}

function syncVoiceButtons() {
  const micLocked = Boolean(audio.channelAfk || audio.channelMuted || audio.serverMuted);
  const micOff = Boolean(audio.muted || micLocked);
  const deafLocked = Boolean(audio.channelAfk);
  const deafOff = Boolean(audio.deafened || deafLocked);

  el.btnMute.classList.toggle('active-danger', micOff);
  el.btnMute.classList.toggle('locked-muted', micLocked);
  el.btnMute.setAttribute('aria-pressed', String(micOff));
  el.iconMicOn.classList.toggle('hidden', micOff);
  el.iconMicOff.classList.toggle('hidden', !micOff);
  el.btnMute.title = audio.channelAfk
    ? 'Microfone bloqueado na sala AFK'
    : audio.channelMuted
      ? 'Microfone bloqueado nesta sala mutada'
      : audio.serverMuted
        ? 'Microfone mutado pelo administrador'
        : prefs.muteShortcutLabel
          ? `Ligar / Desligar microfone (${prefs.muteShortcutLabel})`
          : 'Ligar / Desligar microfone';

  el.btnDeafen.classList.toggle('active-danger', deafOff);
  el.btnDeafen.classList.toggle('locked-muted', deafLocked);
  el.btnDeafen.setAttribute('aria-pressed', String(deafOff));
  el.iconHeadsetOn.classList.toggle('hidden', deafOff);
  el.iconHeadsetOff.classList.toggle('hidden', !deafOff);
  el.btnDeafen.title = audio.channelAfk
    ? 'Áudio bloqueado na sala AFK'
    : prefs.deafenShortcutLabel
      ? `Ligar / Desligar áudio (${prefs.deafenShortcutLabel})`
      : 'Ligar / Desligar áudio';

  el.selfSpeakingDot.classList.toggle('muted', micOff && !deafOff);
  el.selfSpeakingDot.classList.toggle('deafened', deafOff);

  if (el.btnScreenShare) {
    const canShare = Boolean(state.connected && state.currentChannelId && !audio.channelAfk);
    el.btnScreenShare.disabled = !canShare && !state.screenSharing;
    el.btnScreenShare.classList.toggle('live-active', state.screenSharing);
    el.btnScreenShare.setAttribute('aria-pressed', String(state.screenSharing));
    if (el.btnScreenShareLabel) {
      el.btnScreenShareLabel.textContent = state.screenSharing ? 'Parar' : 'Tela';
    }
    el.btnScreenShare.title = state.screenSharing
      ? `Parar transmissão (${state.screenResolution} • ${state.screenFps} FPS)`
      : canShare
        ? 'Compartilhar tela (P2P leve sob demanda)'
        : 'Entre em uma sala de voz para compartilhar tela';
  }
  updateVoiceModeLabel();
}

// =========================================================================
// Compartilhamento de Tela (P2P Sob Demanda — 0% de peso quando desligado)
// =========================================================================
const SCREEN_RES_MAP = {
  '480p': { width: 854, height: 480 },
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 }
};

const SCREEN_BITRATE_MAP = {
  '480p': { 15: 900_000, 30: 1_300_000, 60: 1_900_000 },
  '720p': { 15: 1_700_000, 30: 2_800_000, 60: 4_000_000 },
  '1080p': { 15: 3_000_000, 30: 4_800_000, 60: 7_000_000 }
};

function supportsNativeDesktopCapture() {
  return Boolean(IS_TAURI && window.__TAURI__?.core?.invoke && window.__TAURI__?.core?.Channel);
}

function getScreenPreset(resolution = '720p', fps = 30) {
  const resKey = SCREEN_RES_MAP[resolution] ? resolution : '720p';
  const fpsNum = [15, 30, 60].includes(Number(fps)) ? Number(fps) : 30;
  const dims = SCREEN_RES_MAP[resKey];
  const maxBitrate = SCREEN_BITRATE_MAP[resKey][fpsNum] || 2_800_000;
  return { resolution: resKey, fps: fpsNum, width: dims.width, height: dims.height, maxBitrate };
}

function renderNativeSourcesGrid() {
  if (!el.screenSourcesGrid) return;
  el.screenSourcesGrid.replaceChildren();

  const items = state.nativeSources.filter((s) => s.kind === state.nativeSourceTab);
  if (items.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.style.gridColumn = '1 / -1';
    empty.style.textAlign = 'center';
    empty.style.padding = '18px 0';
    empty.textContent =
      state.nativeSourceTab === 'window'
        ? 'Nenhum aplicativo/jogo aberto encontrado (janelas minimizadas não aparecem). Tente a aba Telas ou clique em Atualizar.'
        : 'Nenhuma tela detectada.';
    el.screenSourcesGrid.appendChild(empty);
    return;
  }

  // Garante um item selecionado por padrão na aba atual
  if (
    !state.selectedNativeSource ||
    !items.some((i) => i.id === state.selectedNativeSource.id && i.kind === state.selectedNativeSource.kind)
  ) {
    state.selectedNativeSource = items.find((i) => i.is_primary) || items[0];
  }

  for (const src of items) {
    const isSel =
      state.selectedNativeSource &&
      state.selectedNativeSource.id === src.id &&
      state.selectedNativeSource.kind === src.kind;

    const card = document.createElement('button');
    card.type = 'button';
    card.className = `screen-source-card${isSel ? ' selected' : ''}`;

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'screen-source-thumb-wrap';
    if (src.thumbnail) {
      const img = document.createElement('img');
      img.className = 'screen-source-thumb';
      img.src = src.thumbnail;
      img.alt = src.title;
      thumbWrap.appendChild(img);
    }
    const resTag = document.createElement('span');
    resTag.className = 'screen-source-res';
    resTag.textContent = `${src.width}×${src.height}`;
    thumbWrap.appendChild(resTag);

    const meta = document.createElement('div');
    meta.className = 'screen-source-meta';
    const titleEl = document.createElement('span');
    titleEl.className = 'screen-source-title';
    titleEl.textContent = src.title;
    titleEl.title = src.title;
    const subEl = document.createElement('span');
    subEl.className = 'screen-source-sub';
    subEl.textContent = src.app_name || '';
    meta.append(titleEl, subEl);

    card.append(thumbWrap, meta);
    card.addEventListener('click', () => {
      state.selectedNativeSource = src;
      renderNativeSourcesGrid();
      syncScreenModalUi();
    });
    el.screenSourcesGrid.appendChild(card);
  }
}

async function refreshNativeCaptureSources() {
  if (!supportsNativeDesktopCapture()) return;
  if (el.screenSourcesGrid) {
    el.screenSourcesGrid.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'muted-text';
    loading.style.gridColumn = '1 / -1';
    loading.style.textAlign = 'center';
    loading.style.padding = '22px 0';
    loading.textContent = 'Capturando prévia das telas e jogos abertos...';
    el.screenSourcesGrid.appendChild(loading);
  }
  if (el.btnStartScreenSubmit) el.btnStartScreenSubmit.disabled = true;
  try {
    const list = await window.__TAURI__.core.invoke('list_capture_sources');
    state.nativeSources = Array.isArray(list) ? list : [];
    const hasWindows = state.nativeSources.some((s) => s.kind === 'window');
    if (state.nativeSourceTab === 'window' && !hasWindows) {
      state.nativeSourceTab = 'monitor';
    }
    renderNativeSourcesGrid();
    syncScreenModalUi();
  } catch (err) {
    console.warn('Falha ao listar fontes nativas:', err);
    state.nativeSources = [];
    renderNativeSourcesGrid();
  } finally {
    if (el.btnStartScreenSubmit && !state.startingScreenShare) {
      el.btnStartScreenSubmit.disabled = false;
    }
  }
}

function syncScreenModalUi() {
  const useNativePicker = supportsNativeDesktopCapture() && !state.screenModalEditMode;
  document.querySelectorAll('[data-screen-res]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.screenRes === state.screenResolution);
  });
  document.querySelectorAll('[data-screen-fps]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.screenFps) === Number(state.screenFps));
  });
  document.querySelectorAll('[data-source-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sourceTab === state.nativeSourceTab);
  });

  el.nativePickerSection?.classList.toggle('hidden', !useNativePicker);
  el.screenNativeBadge?.classList.toggle('hidden', !supportsNativeDesktopCapture());
  el.screenWebHint?.classList.toggle('hidden', useNativePicker);
  el.btnFallbackBrowserPicker?.classList.toggle('hidden', !useNativePicker);

  if (el.screenAudioLabel) {
    if (useNativePicker && state.selectedNativeSource?.kind === 'window') {
      el.screenAudioLabel.textContent = `Capturar APENAS o áudio de "${state.selectedNativeSource.title}" (zero eco da call)`;
    } else if (useNativePicker) {
      el.screenAudioLabel.textContent = 'Capturar áudio do PC excluindo a voz da call automaticamente (WASAPI)';
    } else {
      el.screenAudioLabel.textContent = 'Compartilhar áudio da tela / jogo (quando disponível)';
    }
  }

  const preset = getScreenPreset(state.screenResolution, state.screenFps);
  const mbps = (preset.maxBitrate / 1_000_000).toFixed(1);
  if (el.screenQualityHint) {
    el.screenQualityHint.textContent = `~${mbps} Mbps • P2P direto`;
  }
  if (el.screenShareModalTitle) {
    el.screenShareModalTitle.textContent = state.screenModalEditMode
      ? 'Qualidade da Transmissão'
      : 'Compartilhar Tela (Live)';
  }
  if (el.btnStartScreenSubmit) {
    el.btnStartScreenSubmit.textContent = state.screenModalEditMode
      ? 'Aplicar qualidade agora'
      : useNativePicker
        ? 'Transmitir Agora'
        : 'Escolher tela e iniciar';
  }
  if (el.screenAudioField) {
    el.screenAudioField.classList.toggle('hidden', state.screenModalEditMode);
  }
  if (el.screenAntiEchoField) {
    el.screenAntiEchoField.classList.toggle('hidden', state.screenModalEditMode);
  }
}

function openScreenShareModal(editMode = false) {
  state.screenModalEditMode = Boolean(editMode);
  if (!editMode) {
    state.selectedNativeSource = null;
  }
  if (el.checkScreenAudio) {
    el.checkScreenAudio.checked = Boolean(state.screenHasAudio);
  }
  syncScreenModalUi();
  openModal('modal-screen-share');
  if (!editMode && supportsNativeDesktopCapture()) {
    refreshNativeCaptureSources();
  }
}

function getCurrentChannelLiveUsers() {
  if (!state.currentChannelId) return [];
  const ch = findChannelById(state.currentChannelId);
  if (!ch || !Array.isArray(ch.users)) return [];
  return ch.users.filter((u) => Boolean(u.screenShare?.active));
}

function renderLiveStreamsBar() {
  if (!el.liveStreamsBar) return;
  const liveUsers = getCurrentChannelLiveUsers();
  if (liveUsers.length === 0) {
    el.liveStreamsBar.classList.add('hidden');
    el.liveStreamsBar.replaceChildren();
    return;
  }

  el.liveStreamsBar.replaceChildren();
  for (const u of liveUsers) {
    const isSelf = u.id === state.userId;
    const isWatching = state.watchingStreamerId === u.id;
    const chip = document.createElement('div');
    chip.className = 'live-stream-chip';

    const pill = document.createElement('span');
    pill.className = 'live-pill';
    pill.textContent = 'AO VIVO';

    const label = document.createElement('span');
    label.textContent = `${u.nickname} (${u.screenShare.resolution} • ${u.screenShare.fps} FPS)`;

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    if (isSelf) {
      actionBtn.className = 'btn-danger-sm';
      actionBtn.textContent = 'Parar Live';
      actionBtn.addEventListener('click', () => stopScreenShare());
    } else if (isWatching) {
      actionBtn.className = 'btn-secondary btn-sm';
      actionBtn.textContent = 'Assistindo ✓';
      actionBtn.addEventListener('click', () => stopWatchingScreen());
    } else {
      actionBtn.className = 'btn-primary btn-sm';
      actionBtn.textContent = 'Assistir';
      actionBtn.addEventListener('click', () => startWatchingScreen(u.id));
    }

    chip.append(pill, label, actionBtn);
    el.liveStreamsBar.appendChild(chip);
  }
  el.liveStreamsBar.classList.remove('hidden');
}

function renderScreenStage() {
  if (!el.screenStage || !el.screenVideo) return;

  if (state.watchingStreamerId) {
    const ch = findChannelById(state.currentChannelId);
    const streamer = ch?.users?.find((u) => u.id === state.watchingStreamerId);
    el.screenStage.classList.remove('hidden');
    el.screenStageTitle.textContent = streamer
      ? `Live de ${streamer.nickname}`
      : 'Carregando transmissão...';
    el.screenStageMeta.textContent = streamer?.screenShare
      ? `${streamer.screenShare.resolution} • ${streamer.screenShare.fps} FPS`
      : 'Conectando...';
    el.screenStageViewers.classList.add('hidden');
    el.btnScreenQuality.classList.add('hidden');
    el.screenVolWrap.classList.remove('hidden');
    el.btnScreenClose.textContent = 'Fechar Live';

    el.screenVideo.muted = false;
    el.screenVideo.volume = Math.max(0, Math.min(1, Number(el.sliderScreenVol?.value ?? 80) / 100));
    if (state.watchingStream && el.screenVideo.srcObject !== state.watchingStream) {
      el.screenVideo.srcObject = state.watchingStream;
      el.screenVideo.play().catch(() => {});
    }
    return;
  }

  if (state.screenSharing && state.screenStream) {
    el.screenStage.classList.remove('hidden');
    el.screenStageTitle.textContent = 'Sua transmissão (prévia)';
    el.screenStageMeta.textContent = state.screenAudioLabel
      ? `${state.screenResolution} • ${state.screenFps} FPS • ${state.screenAudioLabel}`
      : `${state.screenResolution} • ${state.screenFps} FPS`;
    const count = state.screenWatchers.size;
    el.screenStageViewers.textContent = count === 1 ? '1 assistindo' : `${count} assistindo`;
    el.screenStageViewers.classList.remove('hidden');
    el.btnScreenQuality.classList.remove('hidden');
    el.screenVolWrap.classList.add('hidden');
    el.btnScreenClose.textContent = 'Parar Live';

    el.screenVideo.muted = true;
    if (el.screenVideo.srcObject !== state.screenStream) {
      el.screenVideo.srcObject = state.screenStream;
      el.screenVideo.play().catch(() => {});
    }
    return;
  }

  if (el.screenVideo.srcObject) {
    el.screenVideo.pause();
    el.screenVideo.srcObject = null;
  }
  el.screenStage.classList.add('hidden');
}

function startScreenAntiEchoDucking(audioCtx, gainNode) {
  stopScreenAntiEchoDucking();
  if (!audioCtx || !gainNode) return;
  let holdUntil = 0;
  state.screenAntiEchoTimer = setInterval(() => {
    if (!state.screenSharing || !audioCtx || audioCtx.state === 'closed') {
      stopScreenAntiEchoDucking();
      return;
    }
    const rms = audio.getRemoteVoiceRms();
    const now = performance.now();
    if (rms > 0.008) {
      holdUntil = now + 260;
    }
    const targetGain = now < holdUntil ? 0.015 : 1.0;
    const tc = targetGain < 0.5 ? 0.012 : 0.14;
    try {
      gainNode.gain.setTargetAtTime(targetGain, audioCtx.currentTime, tc);
    } catch {}
  }, 25);
}

function stopScreenAntiEchoDucking() {
  if (state.screenAntiEchoTimer) {
    clearInterval(state.screenAntiEchoTimer);
    state.screenAntiEchoTimer = null;
  }
}

async function startNativeDesktopScreenShare() {
  if (!state.connected || !state.currentChannelId) {
    showToast('Entre em uma sala de voz primeiro.', true);
    return;
  }
  const source = state.selectedNativeSource;
  if (!source) {
    showToast('Selecione um aplicativo ou tela primeiro.', true);
    return;
  }

  const preset = getScreenPreset(state.screenResolution, state.screenFps);
  const wantAudio = Boolean(el.checkScreenAudio?.checked);
  const wantExtraAntiEcho = Boolean(el.checkScreenAntiEcho?.checked);
  state.screenHasAudio = wantAudio;

  const { Channel, invoke } = window.__TAURI__.core;

  // Canvas oculto para converter frames JPEG nativos em MediaStreamTrack WebRTC (H.264)
  const canvas = document.createElement('canvas');
  canvas.width = preset.width;
  canvas.height = preset.height;
  const ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
  ctx2d.fillStyle = '#000';
  ctx2d.fillRect(0, 0, canvas.width, canvas.height);

  // Usa 60 FPS no canvas para permitir upgrade dinâmico de 15->30->60 FPS via botão "Qualidade"
  // (o ritmo real dos quadros é controlado pelo Rust via cfg.fps).
  const canvasStream = canvas.captureStream(60);
  const videoTrack = canvasStream.getVideoTracks()[0];
  if (!videoTrack) {
    showToast('Falha ao inicializar fluxo de vídeo.', true);
    return;
  }
  try {
    if ('contentHint' in videoTrack) {
      videoTrack.contentHint = preset.fps >= 30 ? 'motion' : 'detail';
    }
  } catch {}

  // Áudio WASAPI Process Loopback (excluindo o PID exato do AudioService do WebView2 -> ZERO eco da call!)
  let screenAudioTrack = null;
  let screenAudioCtx = null;
  let workletNode = null;
  let screenDuckGain = null;
  if (wantAudio) {
    try {
      screenAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      if (screenAudioCtx.state === 'suspended') {
        await screenAudioCtx.resume();
      }
      await screenAudioCtx.audioWorklet.addModule('/js/screenAudioWorklet.js?v=31');
      workletNode = new AudioWorkletNode(screenAudioCtx, 'screen-loopback-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      const dest = screenAudioCtx.createMediaStreamDestination();
      if (wantExtraAntiEcho) {
        screenDuckGain = screenAudioCtx.createGain();
        screenDuckGain.gain.value = 1.0;
        workletNode.connect(screenDuckGain);
        screenDuckGain.connect(dest);
      } else {
        workletNode.connect(dest);
      }
      screenAudioTrack = dest.stream.getAudioTracks()[0] || null;
    } catch (err) {
      console.warn('Aviso ao iniciar AudioWorklet WASAPI:', err);
      if (screenAudioCtx) {
        screenAudioCtx.close().catch(() => {});
        screenAudioCtx = null;
      }
      workletNode = null;
      screenDuckGain = null;
    }
  }

  let decoding = false;
  let pendingJpeg = null;
  const processJpegBuffer = async (buf) => {
    if (!state.nativeCaptureActive) return;
    decoding = true;
    try {
      const blob = new Blob([buf], { type: 'image/jpeg' });
      const bitmap = await createImageBitmap(blob);
      if (state.nativeCaptureActive) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        ctx2d.drawImage(bitmap, 0, 0);
      }
      bitmap.close();
    } catch {}
    decoding = false;
    if (pendingJpeg && state.nativeCaptureActive) {
      const next = pendingJpeg;
      pendingJpeg = null;
      processJpegBuffer(next);
    }
  };

  const onVideo = new Channel();
  onVideo.onmessage = (buf) => {
    if (!state.nativeCaptureActive || !(buf instanceof ArrayBuffer)) return;
    if (decoding) {
      pendingJpeg = buf;
    } else {
      processJpegBuffer(buf);
    }
  };

  const onAudio = new Channel();
  onAudio.onmessage = (buf) => {
    if (!state.nativeCaptureActive || !workletNode || !(buf instanceof ArrayBuffer)) return;
    try {
      workletNode.port.postMessage(buf, [buf]);
    } catch {}
  };

  stopWatchingScreen({ notifyServer: true, silent: true });
  state.nativeCaptureActive = true;
  state.nativeCaptureCanvas = canvas;
  state.nativeCaptureAudioCtx = screenAudioCtx;

  let captureInfo = null;
  try {
    captureInfo = await invoke('start_native_screen_capture', {
      kind: source.kind,
      sourceId: source.id,
      width: preset.width,
      height: preset.height,
      fps: preset.fps,
      captureAudio: Boolean(wantAudio && screenAudioTrack),
      targetPid: source.pid || 0,
      onVideo,
      onAudio
    });
  } catch (err) {
    state.nativeCaptureActive = false;
    videoTrack.stop();
    if (screenAudioTrack) screenAudioTrack.stop();
    if (screenAudioCtx) screenAudioCtx.close().catch(() => {});
    state.nativeCaptureAudioCtx = null;
    state.nativeCaptureCanvas = null;
    showToast(`Erro na captura nativa: ${err}`, true);
    return;
  }

  if (!state.nativeCaptureActive || !state.connected || !state.currentChannelId) {
    state.nativeCaptureActive = false;
    window.__TAURI__.core.invoke('stop_native_screen_capture').catch(() => {});
    videoTrack.stop();
    if (screenAudioTrack) screenAudioTrack.stop();
    if (screenAudioCtx) screenAudioCtx.close().catch(() => {});
    state.nativeCaptureAudioCtx = null;
    state.nativeCaptureCanvas = null;
    return;
  }

  const combinedStream = new MediaStream(
    screenAudioTrack ? [videoTrack, screenAudioTrack] : [videoTrack]
  );

  state.screenStream = combinedStream;
  state.screenSharing = true;
  state.screenWatchers.clear();
  state.screenHasAudio = Boolean(screenAudioTrack);
  state.screenAudioLabel = state.screenHasAudio
    ? captureInfo?.audio_label || (source.kind === 'window' ? 'Áudio isolado do app' : 'Áudio do PC (call excluída)')
    : 'Sem áudio';

  if (wantExtraAntiEcho && screenAudioCtx && screenDuckGain) {
    startScreenAntiEchoDucking(screenAudioCtx, screenDuckGain);
  }

  closeModal('modal-screen-share');
  sendWs({
    type: 'screen-share-state',
    active: true,
    resolution: preset.resolution,
    fps: preset.fps,
    hasAudio: state.screenHasAudio
  });
  syncVoiceButtons();
  renderScreenStage();
  showToast(
    `Live iniciada: ${source.title} (${preset.resolution} • ${preset.fps} FPS • ${state.screenAudioLabel})!`
  );
}

async function startBrowserScreenShare() {
  if (!state.connected || !state.currentChannelId) {
    showToast('Entre em uma sala de voz primeiro.', true);
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showToast('Seu navegador/sistema não suporta captura de tela.', true);
    return;
  }

  const preset = getScreenPreset(state.screenResolution, state.screenFps);
  const wantAudio = Boolean(el.checkScreenAudio?.checked);
  state.screenHasAudio = wantAudio;

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: preset.width, max: preset.width },
        height: { ideal: preset.height, max: preset.height },
        frameRate: { ideal: preset.fps, max: preset.fps }
      },
      audio: wantAudio
    });
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') {
      return;
    }
    showToast(`Não foi possível iniciar a transmissão: ${err?.message || 'erro desconhecido'}`, true);
    return;
  }

  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack) {
    stream.getTracks().forEach((t) => t.stop());
    showToast('Nenhuma tela de vídeo foi selecionada.', true);
    return;
  }

  try {
    if ('contentHint' in videoTrack) {
      videoTrack.contentHint = preset.fps >= 30 ? 'motion' : 'detail';
    }
  } catch {}

  videoTrack.addEventListener('ended', () => {
    stopScreenShare({ notifyServer: true, silent: false });
  });

  stopWatchingScreen({ notifyServer: true, silent: true });

  // No seletor do navegador (getDisplayMedia), o áudio do sistema inclui a call:
  // aplicamos proteção anti-eco automática para evitar que quem assiste se escute falando.
  let finalStream = stream;
  const rawAudioTrack = stream.getAudioTracks()[0] || null;
  if (rawAudioTrack) {
    try {
      const bCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      if (bCtx.state === 'suspended') await bCtx.resume();
      const src = bCtx.createMediaStreamSource(new MediaStream([rawAudioTrack]));
      const duckGain = bCtx.createGain();
      duckGain.gain.value = 1.0;
      const dest = bCtx.createMediaStreamDestination();
      src.connect(duckGain);
      duckGain.connect(dest);
      const processedTrack = dest.stream.getAudioTracks()[0];
      if (processedTrack) {
        finalStream = new MediaStream([videoTrack, processedTrack]);
        state.browserScreenAudioCtx = bCtx;
        state.browserRawAudioTrack = rawAudioTrack;
        startScreenAntiEchoDucking(bCtx, duckGain);
      } else {
        bCtx.close().catch(() => {});
      }
    } catch {}
  }

  if (videoTrack.readyState === 'ended' || !state.connected || !state.currentChannelId) {
    finalStream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {}
    });
    if (state.browserScreenAudioCtx) {
      state.browserScreenAudioCtx.close().catch(() => {});
      state.browserScreenAudioCtx = null;
    }
    if (state.browserRawAudioTrack) {
      try {
        state.browserRawAudioTrack.stop();
      } catch {}
      state.browserRawAudioTrack = null;
    }
    stopScreenAntiEchoDucking();
    return;
  }

  state.nativeCaptureActive = false;
  state.screenStream = finalStream;
  state.screenSharing = true;
  state.screenWatchers.clear();
  state.screenHasAudio = finalStream.getAudioTracks().length > 0;
  state.screenAudioLabel = state.screenHasAudio ? 'Áudio navegador (anti-eco)' : 'Sem áudio';

  closeModal('modal-screen-share');
  sendWs({
    type: 'screen-share-state',
    active: true,
    resolution: preset.resolution,
    fps: preset.fps,
    hasAudio: state.screenHasAudio
  });
  syncVoiceButtons();
  renderScreenStage();
  showToast(`Transmissão iniciada (${preset.resolution} • ${preset.fps} FPS)! Quem quiser pode clicar em Assistir.`);
}

async function applyLiveQualityChange() {
  if (!state.screenSharing || !state.screenStream) return;
  const preset = getScreenPreset(state.screenResolution, state.screenFps);
  if (state.nativeCaptureActive && supportsNativeDesktopCapture()) {
    try {
      await window.__TAURI__.core.invoke('update_native_screen_capture', {
        width: preset.width,
        height: preset.height,
        fps: preset.fps
      });
    } catch (err) {
      console.warn('Aviso ao atualizar qualidade nativa:', err);
    }
  } else {
    const videoTrack = state.screenStream.getVideoTracks()[0];
    if (videoTrack) {
      try {
        await videoTrack.applyConstraints({
          width: { ideal: preset.width, max: preset.width },
          height: { ideal: preset.height, max: preset.height },
          frameRate: { ideal: preset.fps, max: preset.fps }
        });
        if ('contentHint' in videoTrack) {
          videoTrack.contentHint = preset.fps >= 30 ? 'motion' : 'detail';
        }
      } catch (err) {
        console.warn('Aviso ao ajustar constraints da tela:', err);
      }
    }
  }
  await rtc.updateScreenEncoding({
    maxBitrate: preset.maxBitrate,
    maxFramerate: preset.fps
  });
  sendWs({
    type: 'screen-share-state',
    active: true,
    resolution: preset.resolution,
    fps: preset.fps,
    hasAudio: state.screenHasAudio
  });
  closeModal('modal-screen-share');
  syncVoiceButtons();
  renderScreenStage();
  showToast(`Qualidade atualizada para ${preset.resolution} • ${preset.fps} FPS!`);
}

function stopScreenShare({ notifyServer = true, silent = false } = {}) {
  const wasSharing = state.screenSharing || Boolean(state.screenStream) || state.nativeCaptureActive;
  const wasNative = state.nativeCaptureActive;
  state.screenSharing = false;
  state.nativeCaptureActive = false;
  state.screenAudioLabel = '';
  state.screenWatchers.clear();
  stopScreenAntiEchoDucking();

  if (wasNative && supportsNativeDesktopCapture()) {
    window.__TAURI__.core.invoke('stop_native_screen_capture').catch(() => {});
  }
  if (state.nativeCaptureAudioCtx) {
    state.nativeCaptureAudioCtx.close().catch(() => {});
    state.nativeCaptureAudioCtx = null;
  }
  if (state.browserScreenAudioCtx) {
    state.browserScreenAudioCtx.close().catch(() => {});
    state.browserScreenAudioCtx = null;
  }
  if (state.browserRawAudioTrack) {
    try {
      state.browserRawAudioTrack.stop();
    } catch {}
    state.browserRawAudioTrack = null;
  }
  state.nativeCaptureCanvas = null;

  if (state.screenStream) {
    for (const track of state.screenStream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
    state.screenStream = null;
  }

  if (document.fullscreenElement === el.screenVideo) {
    document.exitFullscreen().catch(() => {});
  }

  if (wasSharing) {
    rtc.detachScreenFromAll();
    if (notifyServer && state.connected) {
      sendWs({ type: 'screen-share-state', active: false });
    }
    if (!silent) {
      showToast('Transmissão de tela encerrada.');
    }
  }

  syncVoiceButtons();
  renderScreenStage();
  renderLiveStreamsBar();
}

function startWatchingScreen(streamerId) {
  if (!streamerId || streamerId === state.userId || !state.currentChannelId) return;
  if (state.watchingStreamerId === streamerId) return;
  if (state.watchingStreamerId) {
    stopWatchingScreen({ notifyServer: true, silent: true });
  }
  rtc.clearRemoteScreen(streamerId);
  state.watchingStreamerId = streamerId;
  state.watchingStream = null;
  sendWs({ type: 'watch-screen', streamerId, watching: true });
  renderScreenStage();
  renderLiveStreamsBar();
}

function stopWatchingScreen({ notifyServer = true, silent = false } = {}) {
  const prevStreamer = state.watchingStreamerId;
  if (!prevStreamer) return;
  state.watchingStreamerId = null;
  state.watchingStream = null;
  rtc.clearRemoteScreen(prevStreamer);
  if (notifyServer && state.connected) {
    sendWs({ type: 'watch-screen', streamerId: prevStreamer, watching: false });
  }
  if (document.fullscreenElement === el.screenVideo) {
    document.exitFullscreen().catch(() => {});
  }
  renderScreenStage();
  renderLiveStreamsBar();
  if (!silent) {
    showToast('Você saiu da transmissão.');
  }
}

el.btnScreenShare?.addEventListener('click', () => {
  if (state.screenSharing) {
    stopScreenShare({ notifyServer: true, silent: false });
  } else {
    openScreenShareModal(false);
  }
});

document.querySelectorAll('[data-screen-res]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.screenResolution = btn.dataset.screenRes || '720p';
    syncScreenModalUi();
  });
});

document.querySelectorAll('[data-screen-fps]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.screenFps = Number(btn.dataset.screenFps) || 30;
    syncScreenModalUi();
  });
});

document.querySelectorAll('[data-source-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.nativeSourceTab = btn.dataset.sourceTab || 'window';
    renderNativeSourcesGrid();
    syncScreenModalUi();
  });
});

el.btnRefreshSources?.addEventListener('click', () => {
  refreshNativeCaptureSources();
});

el.btnFallbackBrowserPicker?.addEventListener('click', async () => {
  if (state.startingScreenShare) return;
  state.startingScreenShare = true;
  if (el.btnStartScreenSubmit) el.btnStartScreenSubmit.disabled = true;
  try {
    await startBrowserScreenShare();
  } finally {
    state.startingScreenShare = false;
    if (el.btnStartScreenSubmit) el.btnStartScreenSubmit.disabled = false;
  }
});

el.formScreenShare?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.startingScreenShare) return;
  state.startingScreenShare = true;
  if (el.btnStartScreenSubmit) el.btnStartScreenSubmit.disabled = true;
  try {
    if (state.screenModalEditMode && state.screenSharing) {
      await applyLiveQualityChange();
    } else if (supportsNativeDesktopCapture()) {
      await startNativeDesktopScreenShare();
    } else {
      await startBrowserScreenShare();
    }
  } finally {
    state.startingScreenShare = false;
    if (el.btnStartScreenSubmit) el.btnStartScreenSubmit.disabled = false;
  }
});

el.btnScreenQuality?.addEventListener('click', () => {
  if (state.screenSharing) openScreenShareModal(true);
});

el.btnScreenClose?.addEventListener('click', () => {
  if (state.watchingStreamerId) {
    stopWatchingScreen({ notifyServer: true, silent: false });
  } else if (state.screenSharing) {
    stopScreenShare({ notifyServer: true, silent: false });
  }
});

el.btnScreenFullscreen?.addEventListener('click', () => {
  const target = el.screenVideo;
  if (!target) return;
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else if (target.requestFullscreen) {
    target.requestFullscreen().catch(() => {});
  }
});

el.sliderScreenVol?.addEventListener('input', () => {
  if (el.screenVideo && state.watchingStreamerId) {
    el.screenVideo.volume = Math.max(0, Math.min(1, Number(el.sliderScreenVol.value) / 100));
  }
});

// Modais
function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
  if (id === 'modal-settings') {
    if (state.bindingTarget) {
      cancelShortcutBinding();
    }
    if (audio.micTesting) {
      audio.setMicTesting(false);
      el.btnMicTest.textContent = 'Testar Mic';
      el.btnMicTest.classList.remove('btn-primary');
      el.btnMicTest.classList.add('btn-secondary');
    }
  }
  if (id === 'modal-screen-share') {
    state.nativeSources = [];
    el.screenSourcesGrid?.replaceChildren();
  }
}

document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
});

// Eventos dos Formulários e Botões
el.btnSaveBookmark.addEventListener('click', () => {
  try {
    const normalized = normalizeServerOrigin(el.inputServerUrl.value);
    el.inputServerUrl.value = normalized;
    if (!prefs.bookmarks.includes(normalized)) {
      prefs.bookmarks.unshift(normalized);
      prefs.bookmarks = prefs.bookmarks.slice(0, 8);
      savePrefs(prefs);
      renderBookmarks();
      showToast('Servidor salvo nos favoritos!');
    } else {
      showToast('Este servidor já está nos favoritos.');
    }
  } catch {
    showToast('Informe um endereço válido para salvar.', true);
  }
});

// Botões de mostrar/ocultar senha (olhinho)
document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const targetId = btn.dataset.togglePassword;
    const input = targetId ? document.getElementById(targetId) : null;
    if (!input) return;
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.querySelector('.eye-open')?.classList.toggle('hidden', !showing);
    btn.querySelector('.eye-closed')?.classList.toggle('hidden', showing);
    input.focus();
  });
});

el.inputPassword?.addEventListener('input', updatePasswordStrengthUi);
el.inputPasswordConfirm?.addEventListener('input', updatePasswordStrengthUi);
el.inputUsername?.addEventListener('input', updatePasswordStrengthUi);

// Abas Login / Cadastro
function syncAuthModeUi() {
  const isRegister = state.authMode === 'register';
  document.querySelectorAll('[data-auth-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.authTab === state.authMode);
  });
  el.registerIdentityFields?.classList.toggle('hidden', !isRegister);
  el.registerPasswordExtras?.classList.toggle('hidden', !isRegister);
  el.registerExtraFields?.classList.toggle('hidden', !isRegister);
  el.hintUsername?.classList.toggle('hidden', !isRegister);
  if (el.labelUsername) {
    el.labelUsername.textContent = isRegister ? 'Nome de usuário (login)' : 'Usuário ou E-mail';
  }
  if (el.inputUsername) {
    el.inputUsername.maxLength = isRegister ? 24 : 254;
    el.inputUsername.placeholder = isRegister
      ? 'Ex: joao.silva (usado para entrar)'
      : 'Ex: joaozinho ou seu@email.com';
  }
  if (el.inputRegisterNickname) {
    el.inputRegisterNickname.required = isRegister;
  }
  if (el.inputRegisterEmail) {
    el.inputRegisterEmail.required = isRegister && (state.serverAuthCaps.requireEmail || state.serverAuthCaps.emailVerification);
  }
  if (el.inputPasswordConfirm) {
    el.inputPasswordConfirm.required = isRegister;
  }
  el.inputPassword.autocomplete = isRegister ? 'new-password' : 'current-password';
  el.inputPassword.minLength = isRegister && state.serverAuthCaps.strongPasswords ? 8 : 4;
  el.inputPassword.placeholder = isRegister
    ? 'Mínimo 8 caracteres (senha forte)'
    : 'Sua senha';
  el.btnAuthSubmit.textContent = isRegister
    ? state.serverAuthCaps.emailVerification
      ? 'Enviar código de confirmação'
      : 'Criar Conta e Entrar'
    : 'Entrar no Servidor';
  el.authError.classList.add('hidden');
  if (isRegister) updatePasswordStrengthUi();
}

document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.authMode = btn.dataset.authTab === 'register' ? 'register' : 'login';
    syncAuthModeUi();
  });
});

// Abas das Configurações Gerais (Áudio / Telemetria)
document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.settingsTab;
    document.querySelectorAll('[data-settings-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.settingsTab === tab);
    });
    el.settingsTabAudio?.classList.toggle('hidden', tab !== 'audio');
    el.settingsTabTelemetry?.classList.toggle('hidden', tab !== 'telemetry');
    el.btnRefreshDevices?.classList.toggle('hidden', tab !== 'audio');
  });
});

for (const [checkbox, prefKey] of [
  [el.checkTelemetryEnabled, 'telemetryEnabled'],
  [el.checkTelemetryVoice, 'telemetryShowVoicePing'],
  [el.checkTelemetryCpu, 'telemetryShowCpu'],
  [el.checkTelemetryRam, 'telemetryShowRam']
]) {
  checkbox?.addEventListener('change', () => {
    prefs[prefKey] = checkbox.checked;
    savePrefs(prefs);
    syncTelemetryVisibility();
  });
}

document.querySelectorAll('[data-telemetry-scope]').forEach((btn) => {
  btn.addEventListener('click', () => {
    prefs.telemetryScope = btn.dataset.telemetryScope === 'system' ? 'system' : 'app';
    savePrefs(prefs);
    document.querySelectorAll('[data-telemetry-scope]').forEach((b) => {
      b.classList.toggle('active', b.dataset.telemetryScope === prefs.telemetryScope);
    });
    pollSystemTelemetry();
  });
});

// Abas do Painel de Administração
function selectAdminTab(tab) {
  document.querySelectorAll('[data-admin-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.adminTab === tab);
  });
  el.adminTabAccounts.classList.toggle('hidden', tab !== 'accounts');
  el.adminTabRoles?.classList.toggle('hidden', tab !== 'roles');
  el.adminTabSettings?.classList.toggle('hidden', tab !== 'settings');
  el.adminTabBans.classList.toggle('hidden', tab !== 'bans');
  el.adminTabServers?.classList.toggle('hidden', tab !== 'servers-db');
  if (tab === 'roles' && state.role === 'admin') {
    sendWs({ type: 'admin-action', action: 'list-roles' });
    renderRolesList();
  }
  if (tab === 'settings') {
    syncServerSettingsForm();
  }
  if (tab === 'servers-db' && state.isGlobalAdmin) {
    sendWs({ type: 'admin-action', action: 'list-all-servers' });
  }
}

el.inputSrvEditName?.addEventListener('input', updateServerEditPreview);
el.inputSrvEditIcon?.addEventListener('input', updateServerEditPreview);
el.inputSrvEditDesc?.addEventListener('input', updateServerEditPreview);

el.srvThemeColors?.querySelectorAll('[data-srv-color]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.editServerThemeColor = btn.dataset.srvColor || '';
    el.srvThemeColors.querySelectorAll('[data-srv-color]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    updateServerEditPreview();
  });
});

el.formServerProfile?.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!state.connected || state.role !== 'admin' || !state.activeServer) return;
  const name = (el.inputSrvEditName?.value || '').trim();
  if (name.length < 2) {
    showToast('O nome do servidor deve ter pelo menos 2 caracteres.', true);
    return;
  }
  const icon = (el.inputSrvEditIcon?.value || '').trim().slice(0, 4);
  const description = (el.inputSrvEditDesc?.value || '').trim().slice(0, 140);
  const welcomeMessage = (el.inputSrvEditWelcome?.value || '').trim().slice(0, 200);
  const maxUsersPerChannel = Math.max(2, Math.min(50, Number(el.inputSrvEditMaxUsers?.value) || 16));
  sendWs({
    type: 'admin-action',
    action: 'update-server-profile',
    name,
    icon,
    description,
    themeColor: state.editServerThemeColor || '',
    welcomeMessage,
    maxUsersPerChannel
  });
});

el.checkServerAfkEnabled?.addEventListener('change', () => {
  if (el.serverAfkMinutesField) {
    el.serverAfkMinutesField.style.opacity = el.checkServerAfkEnabled.checked ? '1' : '0.55';
  }
});

el.formServerAfkSettings?.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!state.connected || state.role !== 'admin') return;
  const afkEnabled = Boolean(el.checkServerAfkEnabled?.checked);
  const afkTimeoutMinutes = Math.max(1, Math.min(240, Number(el.inputServerAfkMinutes?.value) || 10));
  sendWs({
    type: 'admin-action',
    action: 'update-server-settings',
    afkEnabled,
    afkTimeoutMinutes
  });
});

document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
  btn.addEventListener('click', () => selectAdminTab(btn.dataset.adminTab));
});

el.newRoleColors?.querySelectorAll('[data-role-color]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.newRoleColor = btn.dataset.roleColor || '#a855f7';
    el.newRoleColors.querySelectorAll('[data-role-color]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });
});

el.formCreateRole?.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.inputNewRoleName.value.trim();
  if (name.length < 2) return;
  sendWs({
    type: 'admin-action',
    action: 'create-role',
    name,
    color: state.newRoleColor || '#a855f7'
  });
  el.inputNewRoleName.value = '';
});

el.inputServerDbSearch?.addEventListener('input', () => {
  state.serverDbSearch = el.inputServerDbSearch.value;
  renderAllServersList();
});

el.inputServerUrl.addEventListener('change', refreshSavedSessionBanner);

async function enterWithSession(origin, token, username, role, nickname = '', rememberLogin = true) {
  if (state.enteringSession) return;
  state.enteringSession = true;
  try {
    const displayNick = nickname || username;
    const resolvedOrigin = normalizeServerOrigin(origin || getDefaultServerOrigin());
    state.rememberLogin = Boolean(rememberLogin);
    prefs.serverUrl = resolvedOrigin;
    prefs.nickname = displayNick;
    if (state.rememberLogin) {
      prefs.sessionsByServer[resolvedOrigin] = { token, username, role };
    } else {
      delete prefs.sessionsByServer[resolvedOrigin];
    }
    savePrefs(prefs);

    state.serverOrigin = resolvedOrigin;
    audio.setNotificationConfig({ serverOrigin: resolvedOrigin });
    state.authToken = token;
    state.username = username;
    state.nickname = displayNick;
    state.role = role || 'user';
    state.pendingEnableMic = Boolean(el.checkEnableMic?.checked);
    el.selfNickname.textContent = displayNick;
    closeModal('modal-connect');
    closeModal('modal-session-closed');

    await audio.ensureContext();

    if (state.ws) {
      const prevWs = state.ws;
      state.ws = null;
      stopPingLoop();
      stopScreenShare({ notifyServer: false, silent: true });
      stopWatchingScreen({ notifyServer: false, silent: true });
      rtc.closeAll();
      state.intentionalDisconnect = false;
      state.currentChannelId = null;
      try {
        prevWs.close(1000, 'Reconnecting');
      } catch {}
    }
    connectWebSocket();
  } finally {
    state.enteringSession = false;
  }
}

el.btnConflictUseHere?.addEventListener('click', () => {
  if (el.btnConflictUseHere) el.btnConflictUseHere.disabled = true;
  if (el.btnConflictKeepOther) el.btnConflictKeepOther.disabled = true;
  state.sessionConflictActive = false;
  closeModal('modal-session-conflict');
  setConnectionUi('connecting', 'Transferindo sessão...');

  if (state.ws && state.ws.readyState === WebSocket.OPEN && state.pendingHelloPayload) {
    sendWs({ ...state.pendingHelloPayload, forceTakeover: true });
    startPingLoop();
  } else {
    state.nextHelloForceTakeover = true;
    connectWebSocket();
  }
});

el.btnConflictKeepOther?.addEventListener('click', async () => {
  state.sessionConflictActive = false;
  state.intentionalDisconnect = true;
  state.pendingHelloPayload = null;
  state.pendingEnableMic = false;
  audio.stopRawMic();
  closeModal('modal-session-conflict');
  if (state.ws) {
    try {
      state.ws.close(1000, 'Kept other session');
    } catch {}
  }

  if (IS_TAURI) {
    showSessionClosedOverlay({
      title: 'Encerrando aplicativo...',
      message: 'Você escolheu manter a outra sessão ativa. Fechando o Ricardinho Speak Desktop.',
      hint: 'Se a janela não fechar automaticamente, clique no botão abaixo.'
    });
    await requestExitCurrentClient();
  } else {
    showSessionClosedOverlay({
      title: 'Sessão encerrada neste navegador',
      message: 'Você escolheu manter o outro acesso ativo. Nenhuma conexão duplicada foi aberta.',
      hint: 'Você já pode fechar esta aba com segurança.'
    });
    await requestExitCurrentClient();
  }
});

el.btnConflictSwitchAccount?.addEventListener('click', () => {
  state.sessionConflictActive = false;
  state.sessionClosedOverlayActive = false;
  state.intentionalDisconnect = true;
  state.pendingHelloPayload = null;
  state.pendingEnableMic = false;
  state.authToken = '';
  audio.stopRawMic();
  closeModal('modal-session-conflict');
  if (state.ws) {
    try {
      state.ws.close(1000, 'Switch account');
    } catch {}
  }
  refreshSavedSessionBanner();
  openModal('modal-connect');
});

el.btnSessionClosedLogin?.addEventListener('click', () => {
  state.sessionClosedOverlayActive = false;
  state.sessionConflictActive = false;
  state.intentionalDisconnect = true;
  closeModal('modal-session-closed');
  refreshSavedSessionBanner();
  openModal('modal-connect');
});

el.btnSessionClosedExit?.addEventListener('click', async () => {
  const closed = await requestExitCurrentClient();
  if (!IS_TAURI && !closed) {
    showToast('Seu navegador bloqueou o fechamento automático — pode fechar esta aba manualmente (Ctrl+W).');
  }
});

el.btnQuickConnect.addEventListener('click', async () => {
  if (state.enteringSession) return;
  try {
    const origin = normalizeServerOrigin(el.inputServerUrl.value);
    const saved = prefs.sessionsByServer?.[origin];
    if (!saved?.token) return;
    el.btnQuickConnect.disabled = true;
    await enterWithSession(origin, saved.token, saved.username, saved.role, '', true);
  } catch {
    showToast('Endereço de servidor inválido.', true);
  } finally {
    el.btnQuickConnect.disabled = false;
  }
});

el.btnForgetSession.addEventListener('click', () => {
  try {
    const origin = normalizeServerOrigin(el.inputServerUrl.value);
    delete prefs.sessionsByServer[origin];
    delete prefs.credentialsByServer[origin];
    savePrefs(prefs);
  } catch {}
  refreshSavedSessionBanner();
  el.inputUsername.focus();
});

el.formConnect.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.authError.classList.add('hidden');

  const username = el.inputUsername.value.trim();
  const password = el.inputPassword.value;
  if (!username || !password) return;

  let origin;
  try {
    origin = normalizeServerOrigin(el.inputServerUrl.value);
  } catch {
    el.authError.textContent = 'Endereço de servidor inválido.';
    el.authError.classList.remove('hidden');
    return;
  }

  const isRegister = state.authMode === 'register';
  const nickname = isRegister ? (el.inputRegisterNickname?.value || '').trim() : '';
  const email = isRegister ? (el.inputRegisterEmail?.value || '').trim().toLowerCase() : '';
  const confirmPassword = isRegister ? el.inputPasswordConfirm?.value || '' : '';

  if (isRegister) {
    if (nickname.length < 2 || nickname.length > 24) {
      el.authError.textContent = 'Informe um apelido (nick) entre 2 e 24 caracteres.';
      el.authError.classList.remove('hidden');
      el.inputRegisterNickname?.focus();
      return;
    }
    if ((state.serverAuthCaps.requireEmail || state.serverAuthCaps.emailVerification) && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      el.authError.textContent = 'Informe um e-mail válido para vincular à sua conta.';
      el.authError.classList.remove('hidden');
      el.inputRegisterEmail?.focus();
      return;
    }
    if (state.serverAuthCaps.strongPasswords) {
      const check = evaluatePasswordStrength(password, username);
      if (!check.ok) {
        el.authError.textContent = check.error;
        el.authError.classList.remove('hidden');
        el.inputPassword?.focus();
        return;
      }
    }
    if (password !== confirmPassword) {
      el.authError.textContent = 'A confirmação de senha não confere.';
      el.authError.classList.remove('hidden');
      el.inputPasswordConfirm?.focus();
      return;
    }
  }

  const useEmailVerify = isRegister && state.serverAuthCaps.emailVerification;
  const endpoint = isRegister
    ? useEmailVerify
      ? '/api/auth/register/start'
      : '/api/auth/register'
    : '/api/auth/login';
  const body = isRegister
    ? {
        username,
        nickname,
        email,
        password,
        confirmPassword,
        adminToken: el.inputRegisterAdminToken.value.trim(),
        inviteCode: el.inputInviteCode.value.trim()
      }
    : { username, password };

  el.btnAuthSubmit.disabled = true;
  try {
    const res = await fetch(`${origin}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      el.authError.textContent = data.error || 'Não foi possível autenticar no servidor.';
      el.authError.classList.remove('hidden');
      return;
    }

    if (data.pending) {
      showRegisterVerifyStep({
        origin,
        email: data.email || email,
        maskedEmail: data.maskedEmail || email,
        password,
        rememberLogin: Boolean(el.checkRememberLogin?.checked),
        resendInSec: data.resendInSec || 60
      });
      return;
    }

    const rememberLogin = Boolean(el.checkRememberLogin?.checked);
    el.inputPassword.value = '';
    if (el.inputPasswordConfirm) el.inputPasswordConfirm.value = '';
    el.inputRegisterAdminToken.value = '';
    state.userTag = data.user.tag || '';
    if (isRegister && data.user.tag) {
      showToast(`Conta criada! Seu perfil é ${data.user.nickname}#${data.user.tag}`);
    }
    await enterWithSession(origin, data.token, data.user.username, data.user.role, data.user.nickname, rememberLogin);
  } catch {
    el.authError.textContent = 'Não foi possível conectar ao servidor informado.';
    el.authError.classList.remove('hidden');
  } finally {
    el.btnAuthSubmit.disabled = false;
  }
});

// Etapa 2 do cadastro: confirmação do código enviado ao e-mail
el.inputVerifyCode?.addEventListener('input', () => {
  el.inputVerifyCode.value = el.inputVerifyCode.value.replace(/\D/g, '').slice(0, 6);
});

el.btnVerifyBack?.addEventListener('click', () => {
  exitRegisterVerifyStep();
});

el.btnResendCode?.addEventListener('click', async () => {
  const pending = state.pendingRegistration;
  if (!pending || state.resendCooldownSec > 0) return;
  el.verifyError?.classList.add('hidden');
  el.btnResendCode.disabled = true;
  try {
    const res = await fetch(`${pending.origin}/api/auth/register/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: pending.email })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      el.verifyError.textContent = data.error || 'Não foi possível reenviar o código.';
      el.verifyError.classList.remove('hidden');
      if (data.retryAfter) startResendCooldown(data.retryAfter);
      else updateResendButtonUi();
      return;
    }
    showToast(`Novo código enviado para ${data.maskedEmail || pending.maskedEmail}!`);
    startResendCooldown(data.resendInSec || 60);
  } catch {
    el.verifyError.textContent = 'Erro de conexão ao reenviar o código.';
    el.verifyError.classList.remove('hidden');
    updateResendButtonUi();
  }
});

el.formVerifyEmail?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pending = state.pendingRegistration;
  if (!pending) return;
  el.verifyError?.classList.add('hidden');

  const code = (el.inputVerifyCode?.value || '').replace(/\D/g, '');
  if (code.length !== 6) {
    el.verifyError.textContent = 'Digite os 6 números do código enviado ao seu e-mail.';
    el.verifyError.classList.remove('hidden');
    el.inputVerifyCode?.focus();
    return;
  }

  el.btnVerifySubmit.disabled = true;
  try {
    const res = await fetch(`${pending.origin}/api/auth/register/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: pending.email, code })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      el.verifyError.textContent = data.error || 'Código inválido ou expirado.';
      el.verifyError.classList.remove('hidden');
      return;
    }

    el.inputPassword.value = '';
    if (el.inputPasswordConfirm) el.inputPasswordConfirm.value = '';
    el.inputRegisterAdminToken.value = '';
    state.userTag = data.user.tag || '';
    exitRegisterVerifyStep();
    showToast(
      data.user.tag
        ? `Conta criada! Seu perfil é ${data.user.nickname}#${data.user.tag}`
        : 'Conta criada com sucesso!'
    );
    await enterWithSession(
      pending.origin,
      data.token,
      data.user.username,
      data.user.role,
      data.user.nickname,
      Boolean(pending.rememberLogin)
    );
  } catch {
    el.verifyError.textContent = 'Erro de conexão ao verificar o código.';
    el.verifyError.classList.remove('hidden');
  } finally {
    el.btnVerifySubmit.disabled = false;
  }
});

function openAdminPanel(mode) {
  state.adminModalMode = mode === 'app' && state.isGlobalAdmin ? 'app' : 'group';
  syncActiveServerInviteUi();
  if (state.role === 'admin') {
    sendWs({ type: 'admin-action', action: 'list-roles' });
    sendWs({ type: 'admin-action', action: 'list-accounts' });
    sendWs({ type: 'admin-action', action: 'list-bans' });
  }
  if (state.adminModalMode === 'app' && state.isGlobalAdmin) {
    sendWs({ type: 'admin-action', action: 'list-all-servers' });
    selectAdminTab(state.activeServerId === 'main' ? 'accounts' : 'servers-db');
  } else {
    selectAdminTab('accounts');
  }
  openModal('modal-bans');
}

el.btnAdmin.addEventListener('click', () => {
  if (!state.connected) {
    showToast('Conecte-se primeiro ao servidor.', true);
    return;
  }
  if (state.isGlobalAdmin) {
    openAdminPanel('app');
    return;
  }
  el.inputAdminToken.value = '';
  el.adminError.classList.add('hidden');
  openModal('modal-admin');
  el.inputAdminToken.focus();
});

el.btnGroupAdmin?.addEventListener('click', () => {
  if (!state.connected || state.role !== 'admin') return;
  openAdminPanel('group');
});

el.btnGroupRename?.addEventListener('click', () => {
  if (!state.connected || state.role !== 'admin' || !state.activeServer) return;
  openAdminPanel('group');
  selectAdminTab('settings');
  setTimeout(() => {
    el.inputSrvEditName?.focus();
    el.inputSrvEditName?.select();
  }, 40);
});

el.btnGroupDelete?.addEventListener('click', () => {
  const srv = state.activeServer;
  if (!state.connected || !srv || srv.isMain) return;
  if (!srv.isOwner && !state.isGlobalAdmin) return;
  if (window.confirm(`Tem certeza que deseja excluir o grupo "${srv.name}"? Ele sumirá imediatamente para todos os membros.`)) {
    sendWs({ type: 'delete-server', serverId: srv.id });
  }
});

el.sliderMasterVol.addEventListener('input', () => {
  prefs.masterVolume = Number(el.sliderMasterVol.value);
  audio.setMasterVolume(prefs.masterVolume / 100);
  el.masterVolLabel.textContent = `${prefs.masterVolume}%`;
  savePrefs(prefs);
});

el.formAdmin.addEventListener('submit', (e) => {
  e.preventDefault();
  const token = el.inputAdminToken.value.trim();
  if (!token) return;
  el.adminError.classList.add('hidden');
  state.sessionAdminToken = token;
  sendWs({ type: 'auth-admin', token });
});

el.btnAccount.addEventListener('click', () => {
  if (!state.connected) {
    refreshSavedSessionBanner();
    openModal('modal-connect');
    return;
  }
  populateProfileModal();
  openModal('modal-profile');
});

el.btnEditNickDock?.addEventListener('click', () => {
  if (!state.connected) {
    refreshSavedSessionBanner();
    openModal('modal-connect');
    return;
  }
  populateProfileModal();
  openModal('modal-profile');
  setTimeout(() => {
    el.inputNewNickname?.focus();
    el.inputNewNickname?.select();
  }, 40);
});

el.formChangeNickname?.addEventListener('submit', (e) => {
  e.preventDefault();
  el.changeNickError?.classList.add('hidden');
  const nextNick = (el.inputNewNickname?.value || '').trim();
  if (nextNick.length < 2 || nextNick.length > 24) {
    if (el.changeNickError) {
      el.changeNickError.textContent = 'O nick deve ter entre 2 e 24 caracteres.';
      el.changeNickError.classList.remove('hidden');
    }
    return;
  }
  sendWs({
    type: 'change-nickname',
    nickname: nextNick
  });
});

el.btnResetNickname?.addEventListener('click', () => {
  if (!state.username) return;
  el.changeNickError?.classList.add('hidden');
  sendWs({
    type: 'change-nickname',
    nickname: state.username
  });
});

el.btnCopyProfileTag?.addEventListener('click', async () => {
  if (!state.userTag) return;
  const full = `${state.nickname || state.username}#${state.userTag}`;
  try {
    await navigator.clipboard.writeText(full);
    showToast(`Copiado: ${full}`);
  } catch {
    showToast(full);
  }
});

el.formChangePassword.addEventListener('submit', (e) => {
  e.preventDefault();
  el.changePassError.classList.add('hidden');
  const newPassword = el.inputNewPass.value;
  const confirmPass = el.inputNewPassConfirm ? el.inputNewPassConfirm.value : newPassword;
  if (newPassword !== confirmPass) {
    el.changePassError.textContent = 'A confirmação da nova senha não confere.';
    el.changePassError.classList.remove('hidden');
    return;
  }
  const strength = evaluatePasswordStrength(newPassword, state.username);
  if (!strength.ok) {
    el.changePassError.textContent = strength.error;
    el.changePassError.classList.remove('hidden');
    return;
  }
  sendWs({
    type: 'change-password',
    currentPassword: el.inputCurrentPass.value,
    newPassword
  });
});

async function triggerUpdateCheck(silent = false) {
  const tauriCore = window.__TAURI__?.core;
  if (!tauriCore?.invoke) {
    if (!silent) showToast('A atualização automática está disponível no app Desktop (Windows).');
    return;
  }
  if (!silent) {
    showToast('Verificando atualizações...');
    if (el.btnTopUpdate) {
      el.btnTopUpdate.disabled = true;
      el.btnTopUpdate.textContent = 'Verificando...';
    }
  }
  try {
    await tauriCore.invoke('check_for_updates', { silent });
  } catch (err) {
    if (!silent) {
      const msg = String(err || '');
      if (/404|status code|fetch/i.test(msg)) {
        showToast('Sem manifesto de update acessível (confira se a Secret TAURI_SIGNING_PRIVATE_KEY está no GitHub e se o repo está público ou GITHUB_TOKEN no Render).', true);
      } else {
        showToast(msg || 'Erro ao verificar atualizações.', true);
      }
    }
  } finally {
    if (!silent && el.btnTopUpdate) {
      el.btnTopUpdate.disabled = false;
      el.btnTopUpdate.textContent = '⬇ Atualizar';
    }
  }
}

el.btnCheckUpdates.addEventListener('click', () => triggerUpdateCheck(false));
el.btnTopUpdate.addEventListener('click', () => triggerUpdateCheck(false));

el.btnLogout.addEventListener('click', () => {
  closeModal('modal-profile');
  stopScreenShare({ notifyServer: true, silent: true });
  stopWatchingScreen({ notifyServer: true, silent: true });
  notifyServerDisconnect({ logout: true });
  if (state.serverOrigin) {
    delete prefs.sessionsByServer[state.serverOrigin];
    delete prefs.credentialsByServer[state.serverOrigin];
    savePrefs(prefs);
  }
  state.authToken = '';
  state.username = '';
  state.nickname = '';
  state.userTag = '';
  state.userEmail = '';
  state.role = 'user';
  state.roleName = 'Usuário';
  state.roleColor = '';
  state.isGlobalAdmin = false;
  state.permissions = {};
  state.serverRoles = [];
  state.accounts = [];
  state.bans = [];
  state.allServers = [];
  state.sessionAdminToken = '';
  state.pendingHelloPayload = null;
  state.pendingEnableMic = false;
  closeUserMiniProfile();
  state.intentionalDisconnect = true;
  audio.playCue('leave');
  audio.stopRawMic();
  rtc.closeAll();
  if (state.ws) {
    state.ws.close(1000, 'Logout');
  } else {
    syncAdminButton();
    refreshSavedSessionBanner();
    exitRegisterVerifyStep();
    openModal('modal-connect');
  }
  showToast('Você saiu da sua conta.');
});

el.formAdminCreateAccount.addEventListener('submit', (e) => {
  e.preventDefault();
  const username = el.adminNewUsername.value.trim();
  const password = el.adminNewPassword.value;
  const role = el.adminNewRole.value;
  if (!username || !password) return;
  sendWs({
    type: 'admin-action',
    action: 'create-account',
    username,
    password,
    role
  });
  el.adminNewUsername.value = '';
  el.adminNewPassword.value = '';
  el.adminNewRole.value = 'user';
});

el.inputAccountSearch.addEventListener('input', () => {
  state.accountSearch = el.inputAccountSearch.value;
  renderAccountsList();
});

el.btnRetryMic.addEventListener('click', async () => {
  await audio.recoverAudio({ forceRebuild: true });
  if (!audio.micAvailable) {
    const ok = await setupMicrophone(true);
    if (ok) showToast('Microfone ativado!');
  } else {
    el.btnRetryMic.textContent = 'Ativar microfone';
    el.audioBanner.classList.add('hidden');
    showToast('Áudio reconectado!');
  }
});

el.btnResetAudio.addEventListener('click', async () => {
  if (!state.connected) return;
  showToast('Reconectando áudio...');
  await audio.rebuildAudioContext();
  await rtc.renegotiateAll();
  showToast('Áudio reconectado!');
});

el.btnMute.addEventListener('click', toggleMute);
el.btnDeafen.addEventListener('click', toggleDeafen);

el.btnSettings.addEventListener('click', async () => {
  await audio.ensureContext();
  await populateAudioDevices();
  openModal('modal-settings');
});

el.btnJumpVoiceServer?.addEventListener('click', () => {
  if (!state.connected || !state.voiceServerId) return;
  if (state.voiceServerId !== state.activeServerId) {
    sendWs({ type: 'switch-server', serverId: state.voiceServerId });
  }
});

el.btnLeaveVoice?.addEventListener('click', () => {
  if (!state.connected || !state.currentChannelId) return;
  sendWs({ type: 'leave-channel' });
});

el.btnGoAfkSettings?.addEventListener('click', () => {
  closeModal('modal-afk-reserved');
  if (state.connected && state.role === 'admin') {
    openAdminPanel('group');
    selectAdminTab('settings');
  }
});

el.btnDisconnect.addEventListener('click', () => {
  stopScreenShare({ notifyServer: true, silent: true });
  stopWatchingScreen({ notifyServer: true, silent: true });
  notifyServerDisconnect();
  state.intentionalDisconnect = true;
  state.pendingEnableMic = false;
  audio.notify('disconnect');
  audio.stopRawMic();
  rtc.closeAll();
  if (state.ws) state.ws.close(1000, 'User disconnected');
});

function openNewChannelModal(preselectedCategoryId = '') {
  if (!state.connected) {
    showToast('Conecte-se primeiro para criar uma sala.', true);
    return;
  }
  const canManage = hasPerm('manageChannels');
  if (!canManage) {
    showToast('Apenas administradores ou cargos autorizados podem criar salas.', true);
    return;
  }
  const categories = (state.serverState.channels || []).filter((c) => c.isCategory);

  el.inputChannelName.value = '';
  el.inputChannelDesc.value = '';
  el.inputChannelPass.value = '';

  if (el.selectChannelCategory) {
    el.selectChannelCategory.replaceChildren();
    const rootOpt = document.createElement('option');
    rootOpt.value = '';
    rootOpt.textContent = 'Sem categoria (raiz)';
    el.selectChannelCategory.appendChild(rootOpt);
    for (const cat of categories) {
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = cat.name;
      el.selectChannelCategory.appendChild(opt);
    }
    el.selectChannelCategory.value = preselectedCategoryId || '';
    el.channelCategoryField?.classList.toggle('hidden', categories.length === 0);
  }

  if (el.channelPermanentField && el.checkChannelPermanent) {
    el.channelPermanentField.classList.toggle('hidden', !canManage);
    el.checkChannelPermanent.checked = canManage;
  }
  if (el.channelMutedField && el.checkChannelMuted) {
    el.channelMutedField.classList.toggle('hidden', !canManage);
    el.checkChannelMuted.checked = false;
  }
  if (el.newChannelModalTitle) {
    el.newChannelModalTitle.textContent = canManage ? 'Criar Sala' : 'Criar Sala Temporária';
  }
  if (el.newChannelHint) {
    el.newChannelHint.textContent = canManage
      ? 'Salas permanentes ficam salvas na árvore mesmo vazias; desmarque para sala temporária.'
      : 'Salas temporárias são removidas automaticamente quando ficam vazias.';
  }

  openModal('modal-new-channel');
  el.inputChannelName.focus();
}

function openCategoryModal(existingCategory = null) {
  if (!state.connected || !hasPerm('manageChannels')) {
    showToast('Apenas administradores podem gerenciar categorias.', true);
    return;
  }
  state.renamingCategoryId = existingCategory ? existingCategory.id : null;
  const titleEl = el.modalNewCategory?.querySelector('h3');
  const submitBtn = el.formNewCategory?.querySelector('button[type="submit"]');
  if (titleEl) {
    titleEl.textContent = existingCategory ? 'Renomear Categoria' : 'Criar Categoria (Árvore)';
  }
  if (submitBtn) {
    submitBtn.textContent = existingCategory ? 'Salvar Nome' : 'Criar Categoria';
  }
  el.inputCategoryName.value = existingCategory ? existingCategory.name : '';
  el.inputCategoryDesc.value = existingCategory ? existingCategory.description || '' : '';
  openModal('modal-new-category');
  el.inputCategoryName.focus();
}

el.btnNewCategory?.addEventListener('click', () => openCategoryModal(null));
el.btnNewChannel.addEventListener('click', () => openNewChannelModal(''));

// Eventos Multi-Servidor (Criar / Entrar / Convite / Renomear)
function openServersModal(initialTab = 'join') {
  if (!state.connected) {
    showToast('Conecte-se primeiro para criar ou entrar em servidores.', true);
    return;
  }
  const tab = initialTab === 'create' ? 'create' : 'join';
  document.querySelectorAll('[data-server-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.serverTab === tab);
  });
  el.formCreateServer?.classList.toggle('hidden', tab !== 'create');
  el.formJoinServer?.classList.toggle('hidden', tab !== 'join');
  el.inputNewServerName.value = '';
  el.inputServerInviteCode.value = '';
  openModal('modal-servers');
  if (tab === 'join') {
    el.inputServerInviteCode.focus();
  } else {
    el.inputNewServerName.focus();
  }
}

el.btnToggleServerUrl?.addEventListener('click', () => {
  if (!el.serverUrlGroup) return;
  const nowHidden = el.serverUrlGroup.classList.toggle('hidden');
  el.btnToggleServerUrl.textContent = nowHidden ? 'Avançado' : 'Ocultar';
});

document.querySelectorAll('[data-server-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.serverTab;
    document.querySelectorAll('[data-server-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.serverTab === tab);
    });
    el.formCreateServer?.classList.toggle('hidden', tab !== 'create');
    el.formJoinServer?.classList.toggle('hidden', tab !== 'join');
  });
});

el.btnAddServer?.addEventListener('click', () => {
  openServersModal(state.servers.length === 0 ? 'join' : 'create');
});

el.formCreateServer?.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.inputNewServerName.value.trim();
  if (name.length < 2) return;
  sendWs({ type: 'create-server', name });
  closeModal('modal-servers');
});

el.formJoinServer?.addEventListener('submit', (e) => {
  e.preventDefault();
  const inviteCode = el.inputServerInviteCode.value.trim();
  if (!inviteCode) return;
  sendWs({ type: 'join-server', inviteCode });
  closeModal('modal-servers');
});

el.formRenameServer?.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.inputRenameServerName.value.trim();
  if (name.length < 2 || !state.renamingServerId) return;
  sendWs({ type: 'rename-server', serverId: state.renamingServerId, name });
  state.renamingServerId = null;
  closeModal('modal-rename-server');
});

async function copyActiveServerInvite() {
  if (!state.activeServer?.inviteCode) return;
  const link = getServerInviteUrl(state.activeServer.inviteCode);
  try {
    await navigator.clipboard.writeText(link);
    showToast(`Link de convite de "${state.activeServer.name}" copiado!`);
  } catch {
    showToast(link);
  }
}

el.btnCopyServerInvite?.addEventListener('click', copyActiveServerInvite);
el.btnAdminCopyInvite?.addEventListener('click', copyActiveServerInvite);
el.btnAdminRegenInvite?.addEventListener('click', () => {
  if (!state.activeServerId) return;
  sendWs({ type: 'regenerate-invite', serverId: state.activeServerId });
});

el.formNewCategory?.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.inputCategoryName.value.trim();
  if (!name) return;
  if (state.renamingCategoryId) {
    sendWs({
      type: 'admin-action',
      action: 'rename-channel',
      targetChannelId: state.renamingCategoryId,
      name,
      description: el.inputCategoryDesc.value.trim()
    });
    state.renamingCategoryId = null;
  } else {
    sendWs({
      type: 'admin-action',
      action: 'create-category',
      name,
      description: el.inputCategoryDesc.value.trim()
    });
  }
  closeModal('modal-new-category');
});

function openEditChannelModal(channel) {
  if (!state.connected || !hasPerm('manageChannels') || !channel || channel.isCategory) {
    showToast('Você não tem permissão para editar esta sala.', true);
    return;
  }
  state.editingChannelId = channel.id;
  el.editChannelName.value = channel.name || '';
  el.editChannelName.disabled = Boolean(channel.isAfk);
  el.editChannelDesc.value = channel.description || '';
  el.editChannelPass.value = '';
  el.editChannelPass.disabled = Boolean(channel.isAfk);
  if (el.checkEditChannelClearPass) el.checkEditChannelClearPass.checked = false;
  el.editChannelClearPassField?.classList.toggle('hidden', !channel.hasPassword || Boolean(channel.isAfk));
  if (el.checkEditChannelMuted) {
    el.checkEditChannelMuted.checked = Boolean(channel.mutedRoom || channel.isAfk);
    el.checkEditChannelMuted.disabled = Boolean(channel.isAfk);
  }

  const categories = (state.serverState.channels || []).filter((c) => c.isCategory);
  if (el.editChannelCategory) {
    el.editChannelCategory.replaceChildren();
    const rootOpt = document.createElement('option');
    rootOpt.value = '';
    rootOpt.textContent = 'Sem categoria (raiz)';
    el.editChannelCategory.appendChild(rootOpt);
    for (const cat of categories) {
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = cat.name;
      el.editChannelCategory.appendChild(opt);
    }
    el.editChannelCategory.value = channel.parentId || '';
    el.editChannelCategoryField?.classList.toggle(
      'hidden',
      categories.length === 0 || channel.id === 'lobby'
    );
  }

  openModal('modal-edit-channel');
  el.editChannelName.focus();
}

el.formEditChannel?.addEventListener('submit', (e) => {
  e.preventDefault();
  const targetChannelId = state.editingChannelId;
  const name = el.editChannelName.value.trim();
  if (!targetChannelId || !name) return;

  const payload = {
    type: 'admin-action',
    action: 'edit-channel',
    targetChannelId,
    name,
    description: el.editChannelDesc.value.trim(),
    mutedRoom: Boolean(el.checkEditChannelMuted?.checked),
    clearPassword: Boolean(el.checkEditChannelClearPass?.checked)
  };
  if (el.editChannelPass.value.trim() && !payload.clearPassword) {
    payload.password = el.editChannelPass.value;
  }
  if (!el.editChannelCategoryField?.classList.contains('hidden')) {
    payload.parentId = el.editChannelCategory.value || '';
  }

  sendWs(payload);
  state.editingChannelId = null;
  closeModal('modal-edit-channel');
  showToast('Configurações da sala atualizadas!');
});

el.formNewChannel.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.inputChannelName.value.trim();
  if (!name) return;

  const canManage = hasPerm('manageChannels');
  const permanent = canManage && Boolean(el.checkChannelPermanent?.checked);
  const mutedRoom = canManage && Boolean(el.checkChannelMuted?.checked);
  const parentId = el.selectChannelCategory?.value || '';

  sendWs({
    type: 'create-channel',
    name,
    description: el.inputChannelDesc.value.trim(),
    password: el.inputChannelPass.value,
    parentId: parentId || null,
    permanent,
    mutedRoom,
    autoJoin: !permanent
  });
  closeModal('modal-new-channel');
});

el.formPassword.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!state.pendingPasswordChannel) return;
  el.passwordError.classList.add('hidden');
  sendWs({
    type: 'join-channel',
    channelId: state.pendingPasswordChannel.id,
    password: el.inputJoinPassword.value
  });
});

async function uploadAndSendMedia(file) {
  if (!file || !state.connected || !state.authToken || state.uploadingMedia) return;

  const allowedImages = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const allowedVideos = ['video/mp4', 'video/webm'];
  const mime = (file.type || '').toLowerCase();
  const isImage = allowedImages.includes(mime);
  const isVideo = allowedVideos.includes(mime);

  if (!isImage && !isVideo) {
    showToast('Formato não suportado. Envie imagem (PNG, JPG, WEBP, GIF) ou vídeo (MP4, WEBM).', true);
    return;
  }

  const maxBytes = isVideo ? 25 * 1024 * 1024 : 8 * 1024 * 1024;
  if (file.size > maxBytes) {
    showToast(`Arquivo muito grande! Limite: ${isVideo ? '25 MB para vídeos' : '8 MB para imagens'}.`, true);
    return;
  }

  state.uploadingMedia = true;
  if (el.mediaUploadStatus) {
    el.mediaUploadStatus.textContent = `Enviando "${file.name || 'mídia'}" (${formatFileSize(file.size)}) — expira em 24h...`;
    el.mediaUploadStatus.classList.remove('hidden');
  }
  if (el.btnAttachMedia) el.btnAttachMedia.disabled = true;

  try {
    const res = await fetch(`${state.serverOrigin}/api/media/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${state.authToken}`,
        'Content-Type': mime,
        'X-Filename': encodeURIComponent(file.name || (isVideo ? 'video.mp4' : 'imagem.png'))
      },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.media?.id) {
      showToast(data.error || 'Falha ao enviar arquivo.', true);
      return;
    }

    const caption = el.chatInput.value.trim();
    sendWs({ type: 'chat', text: caption, attachmentId: data.media.id });
    el.chatInput.value = '';
  } catch {
    showToast('Erro de conexão ao enviar mídia.', true);
  } finally {
    state.uploadingMedia = false;
    if (el.mediaUploadStatus) el.mediaUploadStatus.classList.add('hidden');
    if (el.btnAttachMedia) el.btnAttachMedia.disabled = !(state.connected && Boolean(state.currentChannelId));
    if (el.inputMediaFile) el.inputMediaFile.value = '';
  }
}

el.btnAttachMedia?.addEventListener('click', () => {
  if (!state.connected || !state.currentChannelId || state.uploadingMedia) return;
  el.inputMediaFile?.click();
});

el.inputMediaFile?.addEventListener('change', () => {
  const file = el.inputMediaFile.files?.[0];
  if (file && state.connected && state.currentChannelId) uploadAndSendMedia(file);
});

el.chatInput?.addEventListener('paste', (e) => {
  if (!state.connected || !state.currentChannelId) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.kind === 'file' && /^(image|video)\//i.test(item.type)) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        uploadAndSendMedia(file);
        return;
      }
    }
  }
});

el.chatPanel?.addEventListener('dragover', (e) => {
  if (!state.connected || !state.currentChannelId || state.draggingUser) return;
  if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
    e.preventDefault();
    el.chatPanel.classList.add('drop-file-active');
  }
});

el.chatPanel?.addEventListener('dragleave', (e) => {
  if (!el.chatPanel.contains(e.relatedTarget)) {
    el.chatPanel.classList.remove('drop-file-active');
  }
});

el.chatPanel?.addEventListener('drop', (e) => {
  el.chatPanel.classList.remove('drop-file-active');
  if (!state.connected || !state.currentChannelId || state.draggingUser) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    e.preventDefault();
    uploadAndSendMedia(file);
  }
});

el.modalMediaViewer?.addEventListener('click', (e) => {
  if (e.target === el.modalMediaViewer) {
    closeModal('modal-media-viewer');
  }
});

el.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.chatInput.value.trim();
  if (!text || !state.connected || !state.currentChannelId) return;
  sendWs({ type: 'chat', text });
  el.chatInput.value = '';
});

// Configurações de Áudio
document.querySelectorAll('[data-tx-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    prefs.mode = btn.dataset.txMode;
    savePrefs(prefs);
    applyPrefsToAudioAndUi();
  });
});

document.querySelectorAll('[data-noise-profile]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    prefs.noiseProfile = btn.dataset.noiseProfile;
    savePrefs(prefs);
    applyPrefsToAudioAndUi();
    if (audio.micAvailable) {
      await setupMicrophone(false);
    }
    const labels = { off: 'Desligado', standard: 'Padrão', 'ai-gamer': 'IA Gamer (RNNoise)' };
    showToast(`Filtro de ruído: ${labels[prefs.noiseProfile] || prefs.noiseProfile}`);
  });
});

el.checkKeyboardGuard.addEventListener('change', () => {
  prefs.keyboardGuard = el.checkKeyboardGuard.checked;
  audio.setKeyboardGuard(prefs.keyboardGuard);
  savePrefs(prefs);
});

el.sliderAiStrictness.addEventListener('input', () => {
  prefs.aiSensitivity = Number(el.sliderAiStrictness.value);
  audio.setAiSensitivity(prefs.aiSensitivity / 100);
  el.aiStrictnessLabel.textContent = `${prefs.aiSensitivity}%`;
  savePrefs(prefs);
});

el.sliderVad.addEventListener('input', () => {
  prefs.vadThreshold = Number(el.sliderVad.value);
  audio.setVadThreshold(prefs.vadThreshold);
  el.vadValueLabel.textContent = `${prefs.vadThreshold}%`;
  el.settingsVadMarker.style.left = `${prefs.vadThreshold}%`;
  updateVoiceModeLabel();
  savePrefs(prefs);
});

function cancelShortcutBinding() {
  state.bindingTarget = null;
  el.btnBindPtt.textContent = prefs.pttLabel || 'Sem atalho';
  if (el.btnBindMute) el.btnBindMute.textContent = prefs.muteShortcutLabel || 'Sem atalho';
  if (el.btnBindDeafen) el.btnBindDeafen.textContent = prefs.deafenShortcutLabel || 'Sem atalho';
}

function startShortcutBinding(target) {
  cancelShortcutBinding();
  state.bindingTarget = target;
  const btn = target === 'ptt' ? el.btnBindPtt : target === 'mute' ? el.btnBindMute : el.btnBindDeafen;
  if (btn) btn.textContent = 'Tecla ou Mouse 3/4/5...';
}

el.btnBindPtt.addEventListener('click', () => startShortcutBinding('ptt'));
el.btnBindMute?.addEventListener('click', () => startShortcutBinding('mute'));
el.btnBindDeafen?.addEventListener('click', () => startShortcutBinding('deafen'));

el.btnClearPtt?.addEventListener('click', () => {
  cancelShortcutBinding();
  prefs.pttCode = '';
  prefs.pttLabel = '';
  savePrefs(prefs);
  applyPrefsToAudioAndUi();
  showToast('Atalho de Push-to-Talk removido.');
});

el.btnClearMute?.addEventListener('click', () => {
  cancelShortcutBinding();
  prefs.muteShortcutCode = '';
  prefs.muteShortcutLabel = '';
  savePrefs(prefs);
  applyPrefsToAudioAndUi();
  showToast('Atalho do microfone removido.');
});

el.btnClearDeafen?.addEventListener('click', () => {
  cancelShortcutBinding();
  prefs.deafenShortcutCode = '';
  prefs.deafenShortcutLabel = '';
  savePrefs(prefs);
  applyPrefsToAudioAndUi();
  showToast('Atalho do áudio removido.');
});

el.selectInputDevice.addEventListener('change', async () => {
  prefs.inputDeviceId = el.selectInputDevice.value;
  audio.inputDeviceId = prefs.inputDeviceId;
  savePrefs(prefs);
  if (audio.micAvailable) {
    const ok = await setupMicrophone(true);
    if (ok) showToast('Microfone atualizado.');
  }
});

el.selectOutputDevice.addEventListener('change', async () => {
  prefs.outputDeviceId = el.selectOutputDevice.value;
  savePrefs(prefs);
  await audio.applyOutputDevice(prefs.outputDeviceId);
  showToast('Dispositivo de saída atualizado.');
});

for (const [checkbox, prop] of [
  [el.checkEcho, 'echoCancellation'],
  [el.checkAgc, 'autoGainControl']
]) {
  checkbox.addEventListener('change', async () => {
    prefs[prop] = checkbox.checked;
    audio[prop] = checkbox.checked;
    savePrefs(prefs);
    if (audio.micAvailable) {
      await setupMicrophone(false);
    }
  });
}

document.querySelectorAll('[data-notif-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    prefs.notificationMode = btn.dataset.notifMode;
    savePrefs(prefs);
    applyPrefsToAudioAndUi();
  });
});

el.selectTtsVoice.addEventListener('change', () => {
  prefs.ttsVoiceURI = el.selectTtsVoice.value;
  audio.setNotificationConfig({ voiceURI: prefs.ttsVoiceURI });
  savePrefs(prefs);
});

el.checkAnnounceNick.addEventListener('change', () => {
  prefs.announceNicknames = el.checkAnnounceNick.checked;
  audio.setNotificationConfig({ announceNicknames: prefs.announceNicknames });
  savePrefs(prefs);
});

el.sliderTtsVol.addEventListener('input', () => {
  prefs.ttsVolume = Number(el.sliderTtsVol.value);
  audio.setNotificationConfig({ volume: prefs.ttsVolume / 100 });
  el.ttsVolLabel.textContent = `${prefs.ttsVolume}%`;
  savePrefs(prefs);
});

el.sliderCueVol?.addEventListener('input', () => {
  prefs.cueVolume = Number(el.sliderCueVol.value);
  audio.setNotificationConfig({ cueVolume: prefs.cueVolume / 100 });
  if (el.cueVolLabel) {
    el.cueVolLabel.textContent = prefs.cueVolume === 0 ? '0% (Mudo)' : `${prefs.cueVolume}%`;
  }
  savePrefs(prefs);
});

el.sliderCueVol?.addEventListener('change', async () => {
  await audio.ensureContext();
  if (prefs.cueVolume > 0) {
    audio.playCue('mute', false, true);
  }
});

el.btnTestMuteCue?.addEventListener('click', async () => {
  await audio.ensureContext();
  audio.playCue('mute', false, true);
});

el.btnTestDeafenCue?.addEventListener('click', async () => {
  await audio.ensureContext();
  audio.playCue('deafen', false, true);
});

el.btnTestTts.addEventListener('click', () => {
  try {
    const origin = state.serverOrigin || normalizeServerOrigin(el.inputServerUrl.value);
    audio.setNotificationConfig({ serverOrigin: origin });
  } catch {}
  const sample = audio.buildAnnouncementText('peer-join', { nickname: 'Ricardinho' });
  audio.speakText(sample, { force: true });
});

el.btnMicTest.addEventListener('click', async () => {
  if (!audio.micAvailable) {
    const ok = await setupMicrophone(true);
    if (!ok) return;
  }
  const next = !audio.micTesting;
  audio.setMicTesting(next);
  el.btnMicTest.textContent = next ? 'Parar Teste' : 'Testar Mic';
  el.btnMicTest.classList.toggle('btn-primary', next);
  el.btnMicTest.classList.toggle('btn-secondary', !next);
});

el.btnRefreshDevices.addEventListener('click', async () => {
  await populateAudioDevices();
  showToast('Lista de dispositivos atualizada.');
});

// Atalhos de Teclado e Push-to-Talk
function isTypingElement(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (state.bindingTarget) {
    e.preventDefault();
    if (e.code === 'Escape') {
      cancelShortcutBinding();
      return;
    }

    if (state.bindingTarget === 'ptt') {
      if (MODIFIER_CODES.has(e.code)) return;
      prefs.pttCode = e.code;
      prefs.pttLabel = formatKeyCode(e.code, e.key);
      savePrefs(prefs);
      cancelShortcutBinding();
      applyPrefsToAudioAndUi();
      showToast(`Push-to-Talk definido para [${prefs.pttLabel}]`);
      return;
    }

    const captured = buildShortcutFromEvent(e);
    if (!captured) return;

    if (state.bindingTarget === 'mute') {
      prefs.muteShortcutCode = captured.code;
      prefs.muteShortcutLabel = captured.label;
      savePrefs(prefs);
      cancelShortcutBinding();
      applyPrefsToAudioAndUi();
      const globalTip = IS_TAURI
        ? isSafeForGlobalShortcut(captured.code)
          ? ' (Global — funciona em jogos!)'
          : ' (apenas com a janela em foco — use Ctrl/Alt ou F1–F12 para jogos)'
        : '';
      showToast(`Atalho do Microfone: [${captured.label}]${globalTip}`);
      return;
    }

    if (state.bindingTarget === 'deafen') {
      prefs.deafenShortcutCode = captured.code;
      prefs.deafenShortcutLabel = captured.label;
      savePrefs(prefs);
      cancelShortcutBinding();
      applyPrefsToAudioAndUi();
      const globalTip = IS_TAURI
        ? isSafeForGlobalShortcut(captured.code)
          ? ' (Global — funciona em jogos!)'
          : ' (apenas com a janela em foco — use Ctrl/Alt ou F1–F12 para jogos)'
        : '';
      showToast(`Atalho do Áudio: [${captured.label}]${globalTip}`);
      return;
    }
    return;
  }

  if (e.code === 'Escape') {
    closeContextMenu();
    closeUserMiniProfile();
    [
      'modal-new-channel',
      'modal-edit-channel',
      'modal-new-category',
      'modal-servers',
      'modal-rename-server',
      'modal-invite-expired',
      'modal-afk-moved',
      'modal-afk-reserved',
      'modal-media-viewer',
      'modal-password',
      'modal-settings',
      'modal-admin',
      'modal-bans',
      'modal-profile',
      'modal-screen-share'
    ].forEach(closeModal);
    return;
  }

  if (isTypingElement(e.target)) return;

  if (prefs.mode === 'ptt' && prefs.pttCode && e.code === prefs.pttCode) {
    if (!IS_TAURI || !state.globalShortcutsActive.ptt) {
      if (!e.repeat) audio.setPttPressed(true);
    }
    return;
  }

  if (!e.repeat && prefs.muteShortcutCode && matchesShortcutEvent(e, prefs.muteShortcutCode)) {
    if (!IS_TAURI || !state.globalShortcutsActive.mute) {
      e.preventDefault();
      toggleMute();
    }
    return;
  }

  if (!e.repeat && prefs.deafenShortcutCode && matchesShortcutEvent(e, prefs.deafenShortcutCode)) {
    if (!IS_TAURI || !state.globalShortcutsActive.deafen) {
      e.preventDefault();
      toggleDeafen();
    }
  }
});

window.addEventListener('keyup', (e) => {
  if (prefs.mode === 'ptt' && prefs.pttCode && e.code === prefs.pttCode) {
    if (!IS_TAURI || !state.globalShortcutsActive.ptt) {
      audio.setPttPressed(false);
    }
  }
});

window.addEventListener('blur', () => {
  if (audio.pttPressed) audio.setPttPressed(false);
});

function isMouseShortcutBound(e) {
  if (!MOUSE_BUTTON_MAP[e.button]) return false;
  return (
    (prefs.mode === 'ptt' && matchesMouseShortcutEvent(e, prefs.pttCode)) ||
    matchesMouseShortcutEvent(e, prefs.muteShortcutCode) ||
    matchesMouseShortcutEvent(e, prefs.deafenShortcutCode)
  );
}

window.addEventListener(
  'mousedown',
  (e) => {
    const mapped = MOUSE_BUTTON_MAP[e.button];
    if (!mapped) return;

    if (state.bindingTarget) {
      e.preventDefault();
      e.stopPropagation();
      state.suppressMouseUntil = performance.now() + 300;

      if (state.bindingTarget === 'ptt') {
        prefs.pttCode = mapped.code;
        prefs.pttLabel = mapped.label;
        savePrefs(prefs);
        cancelShortcutBinding();
        applyPrefsToAudioAndUi();
        showToast(`Push-to-Talk definido para [${prefs.pttLabel}]`);
        return;
      }

      const captured = buildMouseShortcutFromEvent(e);
      if (!captured) return;

      if (state.bindingTarget === 'mute') {
        prefs.muteShortcutCode = captured.code;
        prefs.muteShortcutLabel = captured.label;
        savePrefs(prefs);
        cancelShortcutBinding();
        applyPrefsToAudioAndUi();
        showToast(`Atalho do Microfone: [${captured.label}]${IS_TAURI ? ' (Global — funciona em jogos!)' : ''}`);
        return;
      }

      if (state.bindingTarget === 'deafen') {
        prefs.deafenShortcutCode = captured.code;
        prefs.deafenShortcutLabel = captured.label;
        savePrefs(prefs);
        cancelShortcutBinding();
        applyPrefsToAudioAndUi();
        showToast(`Atalho do Áudio: [${captured.label}]${IS_TAURI ? ' (Global — funciona em jogos!)' : ''}`);
        return;
      }
      return;
    }

    if (isMouseShortcutBound(e)) {
      e.preventDefault();
    }

    if (prefs.mode === 'ptt' && matchesMouseShortcutEvent(e, prefs.pttCode)) {
      if (!IS_TAURI || !state.globalShortcutsActive.ptt) {
        audio.setPttPressed(true);
      }
      return;
    }

    if (el.modalConnect.classList.contains('hidden')) {
      if (matchesMouseShortcutEvent(e, prefs.muteShortcutCode)) {
        if (!IS_TAURI || !state.globalShortcutsActive.mute) {
          toggleMute();
        }
        return;
      }
      if (matchesMouseShortcutEvent(e, prefs.deafenShortcutCode)) {
        if (!IS_TAURI || !state.globalShortcutsActive.deafen) {
          toggleDeafen();
        }
      }
    }
  },
  true
);

window.addEventListener(
  'mouseup',
  (e) => {
    if (!MOUSE_BUTTON_MAP[e.button]) return;
    if (performance.now() < state.suppressMouseUntil || isMouseShortcutBound(e)) {
      e.preventDefault();
    }
    if (prefs.mode === 'ptt' && matchesMouseShortcutEvent(e, prefs.pttCode)) {
      if (!IS_TAURI || !state.globalShortcutsActive.ptt) {
        audio.setPttPressed(false);
      }
    }
  },
  true
);

window.addEventListener(
  'auxclick',
  (e) => {
    if (!MOUSE_BUTTON_MAP[e.button]) return;
    if (state.bindingTarget || performance.now() < state.suppressMouseUntil || isMouseShortcutBound(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true
);

// Integração opcional com Open Speak Desktop (Tauri) para atalhos globais em jogos em tela cheia
function syncTauriGlobalShortcuts() {
  const tauriCore = window.__TAURI__?.core;
  if (!tauriCore?.invoke) return;

  const muteGlobal = isSafeForGlobalShortcut(prefs.muteShortcutCode) ? prefs.muteShortcutCode : '';
  const deafenGlobal = isSafeForGlobalShortcut(prefs.deafenShortcutCode) ? prefs.deafenShortcutCode : '';

  tauriCore
    .invoke('set_global_shortcuts', {
      pttEnabled: prefs.mode === 'ptt',
      pttShortcut: prefs.pttCode || '',
      muteShortcut: muteGlobal,
      deafenShortcut: deafenGlobal
    })
    .then((res) => {
      state.globalShortcutsActive = {
        ptt: Boolean(res?.ptt),
        mute: Boolean(res?.mute),
        deafen: Boolean(res?.deafen)
      };
    })
    .catch(() => {
      state.globalShortcutsActive = { ptt: false, mute: false, deafen: false };
    });
}

function initTauriBridge() {
  const tauriEvent = window.__TAURI__?.event;
  if (!tauriEvent?.listen) return;
  if (el.btnTopUpdate) {
    el.btnTopUpdate.classList.toggle('hidden', Boolean(state.isStorePackage));
  }
  if (el.pttHintText) {
    el.pttHintText.textContent =
      'Push-to-Talk Global ativo no Ricardinho Speak Desktop — funciona mesmo dentro de jogos em tela cheia!';
  }
  if (el.shortcutsHintText) {
    el.shortcutsHintText.textContent =
      'Atalhos com Mouse 3/4/5, Ctrl/Alt + tecla, F1–F12 ou Numpad funcionam globalmente no Windows, mesmo dentro de jogos em tela cheia!';
  }
  tauriEvent.listen('global-ptt', (event) => {
    if (state.bindingTarget) return;
    if (prefs.mode === 'ptt') {
      audio.setPttPressed(Boolean(event.payload?.pressed));
    }
  });
  tauriEvent.listen('global-toggle-mute', () => {
    if (state.bindingTarget) return;
    if (el.modalConnect.classList.contains('hidden')) toggleMute();
  });
  tauriEvent.listen('global-toggle-deafen', () => {
    if (state.bindingTarget) return;
    if (el.modalConnect.classList.contains('hidden')) toggleDeafen();
  });
  tauriEvent.listen('tray-toggle-mute', () => {
    if (state.connected) toggleMute();
  });
  tauriEvent.listen('tray-toggle-deafen', () => {
    if (state.connected) toggleDeafen();
  });
  tauriEvent.listen('update-status', (event) => {
    const payload = event.payload || {};
    if (payload.message) {
      showToast(payload.message, payload.status === 'error');
    }
    if (el.btnTopUpdate) {
      if (payload.status === 'downloading') {
        el.btnTopUpdate.textContent = payload.percent ? `Baixando ${payload.percent}%` : 'Baixando...';
      } else if (payload.status === 'restarting') {
        el.btnTopUpdate.textContent = 'Reiniciando...';
      } else {
        el.btnTopUpdate.textContent = '⬇ Atualizar';
      }
    }
  });
  tauriEvent.listen('deep-link', (event) => {
    if (typeof event.payload === 'string') {
      handleDeepLinkUrl(event.payload);
    }
  });
  tauriEvent.listen('native-capture-ended', () => {
    if (state.nativeCaptureActive || state.screenSharing) {
      stopScreenShare({ notifyServer: true, silent: true });
      showToast('A janela compartilhada foi fechada. Transmissão encerrada.');
    }
  });
  tauriEvent.listen('app-closing', () => {
    state.intentionalDisconnect = true;
    // Fecha WebSocket PRIMEIRO (antes de qualquer teardown pesado) e envia aviso HTTP keepalive
    // para que o servidor encerre a sessão imediatamente sem deixar socket zumbi.
    const activeWs = state.ws;
    state.ws = null;
    if (activeWs) {
      try {
        activeWs.close(1000, 'App closed');
      } catch {}
    }
    const disconnectPromise = notifyServerDisconnect();
    stopPingLoop();
    stopScreenShare({ notifyServer: false, silent: true });
    stopWatchingScreen({ notifyServer: false, silent: true });
    audio.stopRawMic();
    rtc.closeAll();
    Promise.race([disconnectPromise, new Promise((r) => setTimeout(r, 350))]).finally(() => {
      window.__TAURI__?.core?.invoke('confirm_exit').catch(() => {});
    });
  });
  syncTauriGlobalShortcuts();
}

async function handleDeepLinkUrl(rawUrl) {
  if (!rawUrl || !rawUrl.toLowerCase().startsWith('openspeak://')) return;
  try {
    const parsed = new URL(rawUrl);
    const serverParam = parsed.searchParams.get('server') || '';
    const canalParam = parsed.searchParams.get('canal') || '';
    const inviteParam = parsed.searchParams.get('convite') || parsed.searchParams.get('invite') || '';

    if (canalParam) {
      INITIAL_CHANNEL_ID = canalParam;
    }
    if (inviteParam) {
      INITIAL_INVITE_CODE = inviteParam;
    }

    if (serverParam) {
      const targetOrigin = normalizeServerOrigin(serverParam);
      el.inputServerUrl.value = targetOrigin;
      prefs.serverUrl = targetOrigin;
      savePrefs(prefs);

      if (state.connected && state.serverOrigin === targetOrigin) {
        if (inviteParam) {
          INITIAL_INVITE_CODE = null;
          sendWs({ type: 'join-server', inviteCode: inviteParam });
          return;
        }
        if (canalParam) {
          const ch = findChannelById(canalParam);
          if (ch) handleChannelClick(ch);
          else sendWs({ type: 'join-channel', channelId: canalParam });
        }
        return;
      }

      if (state.ws) {
        const prevWs = state.ws;
        state.ws = null;
        stopPingLoop();
        stopScreenShare({ notifyServer: false, silent: true });
        stopWatchingScreen({ notifyServer: false, silent: true });
        rtc.closeAll();
        state.intentionalDisconnect = true;
        try {
          prevWs.close(1000, 'Deep link switch');
        } catch {}
      }
      await tryAutoLogin(targetOrigin);
    } else if (inviteParam && state.connected) {
      INITIAL_INVITE_CODE = null;
      sendWs({ type: 'join-server', inviteCode: inviteParam });
    } else if (canalParam && state.connected) {
      const ch = findChannelById(canalParam);
      if (ch) handleChannelClick(ch);
      else sendWs({ type: 'join-channel', channelId: canalParam });
    }
  } catch (err) {
    console.warn('Deep-link inválido:', err);
  }
}

async function fetchWithWakeRetry(url, options = {}, maxAttempts = 4) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, options);
      lastRes = res;
      if (res.status < 500) return res;
    } catch {}
    if (attempt < maxAttempts) {
      setConnectionUi('connecting', 'Acordando servidor...');
      await new Promise((r) => setTimeout(r, attempt * 2500));
    }
  }
  return lastRes;
}

async function tryAutoLogin(explicitOrigin = null) {
  if (state.autoLoginInProgress) return;
  state.autoLoginInProgress = true;
  try {
    let origin;
    try {
      origin = explicitOrigin || normalizeServerOrigin(getDefaultServerOrigin());
    } catch {
      openModal('modal-connect');
      return;
    }

    const savedSession = prefs.sessionsByServer?.[origin];

    if (!savedSession?.token) {
      refreshSavedSessionBanner();
      openModal('modal-connect');
      return;
    }

    setConnectionUi('connecting', 'Entrando...');

    // Valida o token HMAC de 30 dias salvo (com retry para acordar o Render Free)
    const res = await fetchWithWakeRetry(`${origin}/api/auth/me`, {
      headers: { Authorization: `Bearer ${savedSession.token}` }
    });
    if (res && res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.ok && data.user) {
        await enterWithSession(origin, savedSession.token, data.user.username, data.user.role, data.user.nickname, true);
        return;
      }
    }
    if (res && res.status === 401) {
      delete prefs.sessionsByServer[origin];
      savePrefs(prefs);
    }

    setConnectionUi('offline', 'Offline');
    refreshSavedSessionBanner();
    openModal('modal-connect');
  } finally {
    state.autoLoginInProgress = false;
  }
}

async function bootApp() {
  applyPrefsToAudioAndUi();
  syncVoiceButtons();
  syncAdminButton();
  initTauriBridge();

  // Se o app desktop foi aberto via link openspeak://, processa o link direto
  const tauriCore = window.__TAURI__?.core;
  if (tauriCore?.invoke) {
    try {
      state.isStorePackage = Boolean(await tauriCore.invoke('is_store_package'));
    } catch {
      state.isStorePackage = false;
    }
    if (state.isStorePackage) {
      el.btnTopUpdate?.classList.add('hidden');
      el.btnCheckUpdates?.classList.add('hidden');
    } else {
      el.btnTopUpdate?.classList.remove('hidden');
      setTimeout(() => {
        triggerUpdateCheck(true);
      }, 2500);
    }
    try {
      const pending = await tauriCore.invoke('take_pending_deep_link');
      if (typeof pending === 'string' && pending.toLowerCase().startsWith('openspeak://')) {
        await handleDeepLinkUrl(pending);
        return;
      }
    } catch {}
  }

  await tryAutoLogin();
}

// Inicialização
bootApp();
