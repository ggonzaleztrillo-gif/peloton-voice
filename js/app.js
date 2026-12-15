// Registrar Service Worker PWA
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// Referencias DOM
const screenLogin = document.getElementById('screen-login');
const screenRoom = document.getElementById('screen-room');
const inputName = document.getElementById('input-name');
const inputPin = document.getElementById('input-pin');
const loginError = document.getElementById('login-error');
const btnJoin = document.getElementById('btn-join');

const btnMute = document.getElementById('btn-mute');
const micIcon = document.getElementById('mic-icon');
const micLabel = document.getElementById('mic-label');
const micSub = document.getElementById('mic-sub');
const voxLevel = document.getElementById('vox-level');
const ridersList = document.getElementById('riders-list');
const counterBadge = document.getElementById('counter-badge');
const btnLeave = document.getElementById('btn-leave');
const netDot = document.getElementById('net-dot');
const netText = document.getElementById('net-text');

// Modal Admin
const modalAdmin = document.getElementById('modal-admin');
const btnOpenAdmin = document.getElementById('btn-open-admin');
const btnCloseAdmin = document.getElementById('btn-close-admin');
const adminAuthStep = document.getElementById('admin-auth-step');
const adminEditStep = document.getElementById('admin-edit-step');
const inputMasterPass = document.getElementById('input-master-pass');
const btnVerifyAdmin = document.getElementById('btn-verify-admin');
const currentRoomPin = document.getElementById('current-room-pin');
const inputNewPin = document.getElementById('input-new-pin');
const btnSavePin = document.getElementById('btn-save-pin');
const adminMsg = document.getElementById('admin-msg');

// Estado de Sesión
const myId = 'rider_' + Math.random().toString(36).substring(2, 9);
let audioEngine = null;
let inRoom = false;
let currentRiderName = '';
let isFirebaseConnected = false;
const MAX_RIDERS = 10;

// Cargar nombre guardado previamente
inputName.value = localStorage.getItem('peloton_rider_name') || '';

function updateNetStatusUI() {
  if (isFirebaseConnected) {
    netDot.className = 'dot online';
    const turnActive = inRoom && audioEngine && audioEngine.hasTurnServer;
    netText.textContent = turnActive ? 'Señal Conectada · TURN' : 'Señal Conectada';
  } else {
    netDot.className = 'dot reconnecting';
    netText.textContent = 'Reconectando señal...';
  }
}

function resetMuteUI() {
  btnMute.classList.remove('muted');
  micIcon.textContent = '🎙️';
  micLabel.textContent = 'MICRÓFONO ACTIVO';
  micSub.textContent = 'Toca para silenciar en bajadas';
}

async function registerPresence(isInitial) {
  if (!currentRiderName) return;
  const myRef = db.ref(`riders/${myId}`);
  const mySigRef = db.ref(`signaling/${myId}`);

  await myRef.onDisconnect().remove();
  await mySigRef.onDisconnect().remove();

  await myRef.set({
    name: currentRiderName,
    speaking: audioEngine ? audioEngine.isSpeaking : false,
    joinedAt: firebase.database.ServerValue.TIMESTAMP
  });
}

// Monitorear estado de conexión a Internet (3G/4G/5G)
db.ref('.info/connected').on('value', (snap) => {
  isFirebaseConnected = snap.val() === true;
  updateNetStatusUI();

  if (isFirebaseConnected && inRoom && audioEngine) {
    registerPresence(false).catch(() => {});
    audioEngine.handleNetworkOnline();
  }
});

// UNIRSE AL GRUPO
btnJoin.addEventListener('click', async () => {
  const name = inputName.value.trim();
  const pin = inputPin.value.trim();
  loginError.classList.add('hidden');

  if (!name || !pin) {
    showError('Escribe tu nombre y la clave del grupo.');
    return;
  }

  btnJoin.disabled = true;
  btnJoin.textContent = 'CONECTANDO...';

  try {
    // 1. Verificar Clave Única y endpoint TURN opcional en Firebase
    const [pinSnap, turnSnap] = await Promise.all([
      db.ref('config/room_pin').once('value'),
      db.ref('config/turn_endpoint').once('value').catch(() => null)
    ]);
    const validPin = pinSnap.val() || '1234'; // Clave inicial por defecto
    const remoteTurnEndpoint = turnSnap && typeof turnSnap.val === 'function' ? turnSnap.val() : null;

    if (pin !== String(validPin)) {
      showError('Clave incorrecta. Pídela al administrador.');
      resetJoinBtn();
      return;
    }

    // 2. Verificar límite de 10 ciclistas
    const ridersSnap = await db.ref('riders').once('value');
    const currentRiders = ridersSnap.val() || {};
    const activeCount = Object.keys(currentRiders).filter((id) => id !== myId).length;
    if (activeCount >= MAX_RIDERS) {
      showError('El grupo está lleno (máximo 10 ciclistas).');
      resetJoinBtn();
      return;
    }

    // 3. Inicializar Audio, Micrófono Bluetooth y credenciales Cloudflare TURN
    audioEngine = new PelotonAudioEngine(
      db,
      myId,
      (speaking) => {
        if (inRoom) {
          db.ref(`riders/${myId}/speaking`).set(speaking).catch(() => {});
        }
      },
      (level) => {
        voxLevel.style.width = level + '%';
      }
    );
    await audioEngine.init({ roomPin: pin, remoteTurnEndpoint });

    // 4. Registrar presencia con desconexión automática si pierde internet
    currentRiderName = name;
    localStorage.setItem('peloton_rider_name', name);
    inRoom = true;
    await registerPresence(true);

    // 5. Resetear UI y escuchar lista de ciclistas en tiempo real
    resetMuteUI();
    updateNetStatusUI();
    listenRiders();

    // Cambiar pantalla
    screenLogin.classList.remove('active');
    screenRoom.classList.add('active');
  } catch (err) {
    inRoom = false;
    currentRiderName = '';
    if (audioEngine) {
      audioEngine.destroy();
      audioEngine = null;
    }

    if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || err.name === 'NotFoundError')) {
      showError('Debes permitir el acceso al micrófono para hablar.');
    } else {
      showError('No se pudo conectar al audio o a la sala. Verifica tu conexión.');
    }
  } finally {
    resetJoinBtn();
  }
});

function listenRiders() {
  db.ref('riders').off();
  db.ref('riders').on('value', (snapshot) => {
    const riders = snapshot.val() || {};
    const ids = Object.keys(riders).filter((id) => riders[id] && riders[id].name);

    counterBadge.textContent = `${ids.length} / ${MAX_RIDERS}`;
    ridersList.innerHTML = '';

    ids.forEach((id) => {
      const rider = riders[id];
      const li = document.createElement('li');
      li.className = 'rider-item' + (rider.speaking ? ' speaking' : '');

      const nameSpan = document.createElement('span');
      nameSpan.textContent = `🚴 ${rider.name}${id === myId ? ' (Tú)' : ''}`;

      const statusSpan = document.createElement('span');
      statusSpan.textContent = rider.speaking ? '🔊 Hablando' : '🎧';

      li.appendChild(nameSpan);
      li.appendChild(statusSpan);
      ridersList.appendChild(li);
    });

    // Sincronizar conexiones WebRTC activas y cerrar las de quienes salieron
    if (audioEngine) {
      audioEngine.syncPeers(ids);
    }
  });
}

// BOTÓN SILENCIAR / ACTIVAR MICRÓFONO
btnMute.addEventListener('click', () => {
  if (!audioEngine) return;
  const muted = audioEngine.toggleMute();
  if (muted) {
    btnMute.classList.add('muted');
    micIcon.textContent = '🔇';
    micLabel.textContent = 'MICRÓFONO SILENCIADO';
    micSub.textContent = 'Sigues escuchando al pelotón';
  } else {
    resetMuteUI();
  }
});

// DESCONECTAR Y SALIR
btnLeave.addEventListener('click', async () => {
  inRoom = false;
  currentRiderName = '';

  db.ref('riders').off();

  if (audioEngine) {
    audioEngine.destroy();
    audioEngine = null;
  }

  try {
    await db.ref(`riders/${myId}`).onDisconnect().cancel();
    await db.ref(`signaling/${myId}`).onDisconnect().cancel();
  } catch (e) {}

  try {
    await db.ref(`riders/${myId}`).remove();
  } catch (e) {}

  voxLevel.style.width = '0%';
  ridersList.innerHTML = '';
  resetMuteUI();
  updateNetStatusUI();

  screenRoom.classList.remove('active');
  screenLogin.classList.add('active');
});

// LÓGICA PANEL ADMINISTRADOR
btnOpenAdmin.addEventListener('click', () => {
  modalAdmin.classList.remove('hidden');
  adminAuthStep.classList.remove('hidden');
  adminEditStep.classList.add('hidden');
  adminMsg.classList.add('hidden');
  inputMasterPass.value = '';
});

btnCloseAdmin.addEventListener('click', () => modalAdmin.classList.add('hidden'));

btnVerifyAdmin.addEventListener('click', async () => {
  if (inputMasterPass.value === ADMIN_MASTER_PASSWORD) {
    adminAuthStep.classList.add('hidden');
    adminEditStep.classList.remove('hidden');
    adminMsg.classList.add('hidden');
    const snap = await db.ref('config/room_pin').once('value');
    currentRoomPin.textContent = snap.val() || '1234';
  } else {
    showAdminMsg('Contraseña maestra incorrecta.', true);
  }
});

btnSavePin.addEventListener('click', async () => {
  const newPin = inputNewPin.value.trim();
  if (!newPin) return;
  await db.ref('config/room_pin').set(newPin);
  currentRoomPin.textContent = newPin;
  inputNewPin.value = '';
  showAdminMsg('¡Clave actualizada! Ya puedes compartirla con el grupo.', false);
});

function showError(msg) {
  loginError.textContent = msg;
  loginError.classList.remove('hidden');
}

function resetJoinBtn() {
  btnJoin.disabled = false;
  btnJoin.textContent = 'UNIRSE AL GRUPO';
}

function showAdminMsg(msg, isError) {
  adminMsg.textContent = msg;
  adminMsg.style.color = isError ? '#ef4444' : '#10b981';
  adminMsg.classList.remove('hidden');
}