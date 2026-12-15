class PelotonAudioEngine {
  static _sharedAudioCtx = null;

  static unlockAudio() {
    try {
      const AudioCtx = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext))
        || (typeof AudioContext !== 'undefined' ? AudioContext : null);
      if (!AudioCtx) return;

      if (!PelotonAudioEngine._sharedAudioCtx || PelotonAudioEngine._sharedAudioCtx.state === 'closed') {
        PelotonAudioEngine._sharedAudioCtx = new AudioCtx();
      }
      const ctx = PelotonAudioEngine._sharedAudioCtx;
      if (typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {});
      }
      if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
        const buffer = ctx.createBuffer(1, 1, 22050);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        if (typeof source.start === 'function') {
          source.start(0);
        }
      }
    } catch (e) {}
  }

  constructor(db, myId, onSpeakingChange, onLevelUpdate, turnConfig) {
    this.db = db;
    this.myId = myId;
    this.onSpeakingChange = onSpeakingChange;
    this.onLevelUpdate = onLevelUpdate;
    this.turnConfig = turnConfig || (typeof CLOUDFLARE_TURN_CONFIG !== 'undefined' ? CLOUDFLARE_TURN_CONFIG : {});

    this.onPeerStatusChange = null;
    this.onAudioBlocked = null;
    this.audioContainer = (typeof document !== 'undefined' && typeof document.getElementById === 'function')
      ? (document.getElementById('remote-audio-container') || document.body || null)
      : null;

    this.localStream = null;
    this.peers = {}; // { peerId: RTCPeerConnection }
    this.audioElements = {}; // { peerId: HTMLAudioElement }
    this.peerSessions = {}; // { peerId: sessionId }
    this.remoteDescReady = {}; // { peerId: boolean }
    this.settingRemoteDesc = {}; // { peerId: sessionId }
    this.pendingCandidates = {}; // { peerId: Array<{ ice, sessionId }> }
    this.connectingPeers = {}; // { peerId: boolean }
    this.subscribedSenders = {}; // { senderId: { offerRef, offerCb, answerRef, answerCb, candidatesRef, candidatesCb, reconnectRef, reconnectCb } }

    this.peerStatuses = {}; // { peerId: 'connecting' | 'connected' | 'relay' | 'reconnecting' | 'blocked_retrying' }
    this.peerFailCounts = {}; // { peerId: number }
    this.blockedAudioPeers = new Set();

    this.reconnectTimers = {};
    this.disconnectGraceTimers = {};
    this.handshakeTimers = {};
    this.fallbackTimers = {};

    this.activeRiders = new Set();
    this.hasReceivedRidersList = false;

    this.isMuted = false;
    this.isSpeaking = false;
    this.alwaysOpen = false;
    this.audioBlocked = false;

    this.audioContext = null;
    this.keepAliveOscillator = null;
    this.vadSourceNode = null;
    this.vadFilterIn = null;
    this.vadAnalyser = null;
    this._vadCheckFn = null;
    this.wakeLock = null;
    this.vadRafId = null;
    this.silenceTimer = null;
    this.turnRefreshTimer = null;

    this.mySigRef = null;
    this.mySigChildAddedCb = null;
    this._onVisibilityChange = null;
    this._onWindowOnline = null;

    this.roomPin = null;
    this.remoteTurnEndpoint = null;
    this.hasTurnServer = false;
    this.destroyed = false;

    // Servidores STUN públicos gratuitos (Cloudflare anycast + Google) como base
    this.defaultIceServers = [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.cloudflare.com:443' },
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ];

    this.rtcConfig = {
      iceServers: [...this.defaultIceServers],
      iceCandidatePoolSize: 1,
      iceTransportPolicy: this.turnConfig.forceRelay ? 'relay' : 'all'
    };
  }

  async init(options = {}) {
    this.destroyed = false;

    if (typeof options === 'string') {
      this.roomPin = options;
      this.remoteTurnEndpoint = null;
    } else if (options && typeof options === 'object') {
      this.roomPin = options.roomPin || null;
      this.remoteTurnEndpoint = options.remoteTurnEndpoint || null;
      if (typeof options.onPeerStatusChange === 'function') {
        this.onPeerStatusChange = options.onPeerStatusChange;
      }
      if (typeof options.onAudioBlocked === 'function') {
        this.onAudioBlocked = options.onAudioBlocked;
      }
      if (options.audioContainer) {
        this.audioContainer = options.audioContainer;
      }
    }

    if (!this.audioContainer && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      this.audioContainer = document.getElementById('remote-audio-container') || document.body || null;
    }

    // 1. Capturar micrófono con filtros anti-viento y bajo consumo de datos
    this.localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 16000
      },
      video: false
    });

    if (this.destroyed) {
      this.destroy();
      return;
    }

    // 2. Cargar credenciales Cloudflare TURN (o hacer fallback a STUN sin bloquear)
    await this.loadIceServers(this.roomPin, this.remoteTurnEndpoint);
    if (this.destroyed) {
      this.destroy();
      return;
    }
    this.setupTurnRefresh();

    // 3. Activar detección de voz (VAD en banda vocal Bluetooth)
    this.setupVAD();

    // 4. Mantener audio activo en segundo plano (Crucial para iPhone/Android en el bolsillo)
    await this.enableBackgroundSurvival();

    // 5. Escuchar señalización WebRTC en Firebase
    this.listenSignaling();
  }

  normalizeIceServers(payload) {
    let raw = payload;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      raw = payload.iceServers;
    }
    if (!raw) return [];
    const arr = Array.isArray(raw) ? raw : [raw];
    return arr.filter(
      (entry) => entry && entry.urls && (typeof entry.urls === 'string' || Array.isArray(entry.urls))
    );
  }

  containsTurnUrl(servers) {
    if (!Array.isArray(servers)) return false;
    return servers.some((entry) => {
      if (!entry || !entry.urls) return false;
      const list = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
      return list.some((u) => typeof u === 'string' && /^(turn|turns):/i.test(u.trim()));
    });
  }

  async loadIceServers(roomPin, remoteTurnEndpoint) {
    const endpoint = String(remoteTurnEndpoint || this.turnConfig.credentialsEndpoint || '').trim();
    const staticServers = Array.isArray(this.turnConfig.staticIceServers)
      ? this.turnConfig.staticIceServers
      : [];
    const policy = this.turnConfig.forceRelay ? 'relay' : 'all';

    let fetchedServers = [];
    if (endpoint && typeof fetch === 'function') {
      const timeoutMs = Number(this.turnConfig.fetchTimeoutMs) || 4000;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

      try {
        const headers = { 'Content-Type': 'application/json' };
        if (roomPin) headers['X-Room-Pin'] = String(roomPin);

        const fetchOptions = {
          method: 'POST',
          headers,
          body: JSON.stringify({
            pin: roomPin ? String(roomPin) : '',
            riderId: this.myId
          })
        };
        if (controller) fetchOptions.signal = controller.signal;

        let res = await fetch(endpoint, fetchOptions);
        if (res.status === 405) {
          const getHeaders = {};
          if (roomPin) getHeaders['X-Room-Pin'] = String(roomPin);
          const getOpts = { method: 'GET', headers: getHeaders };
          if (controller) getOpts.signal = controller.signal;
          res = await fetch(endpoint, getOpts);
        }

        if (res.ok) {
          const data = await res.json();
          fetchedServers = this.normalizeIceServers(data);
        }
      } catch (e) {
        // Fallback silencioso a STUN si el Worker no responde o no está disponible
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const iceServers = fetchedServers.length > 0
      ? [...fetchedServers, ...staticServers]
      : [...this.defaultIceServers, ...staticServers];

    this.rtcConfig = {
      iceServers,
      iceCandidatePoolSize: 1,
      iceTransportPolicy: policy
    };
    this.hasTurnServer = this.containsTurnUrl(iceServers);
    return this.hasTurnServer;
  }

  setupTurnRefresh() {
    if (this.turnRefreshTimer) {
      clearInterval(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }

    const endpoint = String(this.remoteTurnEndpoint || this.turnConfig.credentialsEndpoint || '').trim();
    if (!endpoint || this.destroyed) return;

    const intervalMs = Number(this.turnConfig.refreshIntervalMs) || (6 * 60 * 60 * 1000);
    this.turnRefreshTimer = setInterval(async () => {
      if (this.destroyed) return;
      await this.loadIceServers(this.roomPin, this.remoteTurnEndpoint);
      if (this.destroyed) return;

      Object.values(this.peers).forEach((pc) => {
        try {
          if (pc && typeof pc.setConfiguration === 'function') {
            pc.setConfiguration(this.rtcConfig);
          }
        } catch (e) {}
      });
    }, intervalMs);
  }

  attachStreamToVAD(stream) {
    if (!this.audioContext || !this.vadFilterIn || !stream) return;
    if (this.vadSourceNode) {
      try {
        this.vadSourceNode.disconnect();
      } catch (e) {}
      this.vadSourceNode = null;
    }
    try {
      const source = this.audioContext.createMediaStreamSource(stream);
      source.connect(this.vadFilterIn);
      this.vadSourceNode = source;
    } catch (e) {}
  }

  setupVAD() {
    const AudioCtx = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext))
      || (typeof AudioContext !== 'undefined' ? AudioContext : null);
    if (!AudioCtx || !this.localStream) return;

    if (PelotonAudioEngine._sharedAudioCtx && PelotonAudioEngine._sharedAudioCtx.state !== 'closed') {
      this.audioContext = PelotonAudioEngine._sharedAudioCtx;
      PelotonAudioEngine._sharedAudioCtx = null;
    } else {
      this.audioContext = new AudioCtx();
    }

    if (this.audioContext.state === 'suspended' && typeof this.audioContext.resume === 'function') {
      this.audioContext.resume().catch(() => {});
    }

    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = 512;
    this.vadAnalyser = analyser;

    if (typeof this.audioContext.createBiquadFilter === 'function' && typeof this.audioContext.createGain === 'function') {
      const highpass = this.audioContext.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 220;

      const lowpass = this.audioContext.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 3600;

      const zeroGain = this.audioContext.createGain();
      zeroGain.gain.value = 0;

      highpass.connect(lowpass);
      lowpass.connect(analyser);
      analyser.connect(zeroGain);
      zeroGain.connect(this.audioContext.destination);

      this.vadFilterIn = highpass;
    } else {
      this.vadFilterIn = analyser;
      if (typeof this.audioContext.createGain === 'function') {
        const zeroGain = this.audioContext.createGain();
        zeroGain.gain.value = 0;
        analyser.connect(zeroGain);
        zeroGain.connect(this.audioContext.destination);
      }
    }

    this.attachStreamToVAD(this.localStream);

    const sampleCount = analyser.fftSize || 512;
    const floatBuffer = (typeof Float32Array !== 'undefined' && typeof analyser.getFloatTimeDomainData === 'function')
      ? new Float32Array(sampleCount)
      : null;
    const byteBuffer = new Uint8Array(sampleCount);

    const checkVolume = () => {
      if (this.destroyed || !this.localStream) return;

      const track = this.localStream.getAudioTracks()[0] || null;
      let rms = 0;

      if (floatBuffer && typeof analyser.getFloatTimeDomainData === 'function') {
        analyser.getFloatTimeDomainData(floatBuffer);
        let sumSq = 0;
        for (let i = 0; i < floatBuffer.length; i++) {
          const sample = floatBuffer[i];
          sumSq += sample * sample;
        }
        rms = Math.sqrt(sumSq / (floatBuffer.length || 1));
      } else if (typeof analyser.getByteTimeDomainData === 'function') {
        analyser.getByteTimeDomainData(byteBuffer);
        let sumSq = 0;
        for (let i = 0; i < byteBuffer.length; i++) {
          const sample = (byteBuffer[i] - 128) / 128;
          sumSq += sample * sample;
        }
        rms = Math.sqrt(sumSq / (byteBuffer.length || 1));
      }

      // Actualizar barra visual (calibrado para micrófonos Bluetooth HFP y móviles)
      const level = Math.min(100, Math.round((rms / 0.14) * 100));
      if (this.onLevelUpdate) this.onLevelUpdate(this.isMuted ? 0 : level);

      // Umbral RMS con histéresis para banda vocal Bluetooth
      const onsetThreshold = 0.012;
      const sustainThreshold = 0.008;
      const activeThreshold = this.isSpeaking ? sustainThreshold : onsetThreshold;

      if (!this.isMuted && rms > activeThreshold) {
        if (this.silenceTimer) {
          clearTimeout(this.silenceTimer);
          this.silenceTimer = null;
        }
        if (!this.isSpeaking) {
          this.isSpeaking = true;
          if (this.onSpeakingChange) this.onSpeakingChange(true);
        }
        if (track) track.enabled = true;
      } else if (this.isSpeaking) {
        if (track) track.enabled = !this.isMuted;
        if (!this.silenceTimer) {
          this.silenceTimer = setTimeout(() => {
            this.silenceTimer = null;
            if (this.destroyed) return;
            this.isSpeaking = false;
            if (track) track.enabled = this.isMuted ? false : this.alwaysOpen;
            if (this.onSpeakingChange) this.onSpeakingChange(false);
          }, 800); // Mantiene 0.8s extra para no cortar finales de frase
        }
      } else {
        if (track) track.enabled = this.isMuted ? false : this.alwaysOpen;
      }

      this.vadRafId = requestAnimationFrame(checkVolume);
    };

    this._vadCheckFn = checkVolume;
    checkVolume();
  }

  setAlwaysOpen(enabled) {
    this.alwaysOpen = Boolean(enabled);
    const track = this.localStream ? this.localStream.getAudioTracks()[0] : null;
    if (track) {
      track.enabled = this.isMuted ? false : (this.alwaysOpen ? true : this.isSpeaking);
    }
    return this.alwaysOpen;
  }

  toggleAlwaysOpen() {
    return this.setAlwaysOpen(!this.alwaysOpen);
  }

  async listAudioInputs() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return (devices || []).filter((d) => d && d.kind === 'audioinput');
    } catch (e) {
      return [];
    }
  }

  getActiveDeviceId() {
    const track = this.localStream ? this.localStream.getAudioTracks()[0] : null;
    if (track && typeof track.getSettings === 'function') {
      const settings = track.getSettings();
      return (settings && settings.deviceId) || '';
    }
    return '';
  }

  async switchMicrophone(deviceId) {
    if (this.destroyed || typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return null;
    }

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    const newStream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false
    });

    if (this.destroyed) {
      newStream.getTracks().forEach((t) => t.stop());
      return null;
    }

    const newTrack = newStream.getAudioTracks()[0] || null;
    if (newTrack) {
      newTrack.enabled = this.isMuted ? false : (this.alwaysOpen ? true : this.isSpeaking);
    }

    const replaceTasks = [];
    Object.values(this.peers).forEach((pc) => {
      if (pc && typeof pc.getSenders === 'function' && newTrack) {
        pc.getSenders().forEach((sender) => {
          if (sender.track && sender.track.kind === 'audio' && typeof sender.replaceTrack === 'function') {
            replaceTasks.push(sender.replaceTrack(newTrack).catch(() => {}));
          }
        });
      }
    });
    await Promise.all(replaceTasks);

    const oldStream = this.localStream;
    this.localStream = newStream;
    this.attachStreamToVAD(newStream);

    if (oldStream) {
      oldStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch (e) {}
      });
    }

    return newTrack;
  }

  setAudioBlocked(blocked) {
    const next = Boolean(blocked);
    if (this.audioBlocked !== next) {
      this.audioBlocked = next;
      if (typeof this.onAudioBlocked === 'function') {
        this.onAudioBlocked(next);
      }
    }
  }

  async tryPlayAudio(peerId, audio) {
    if (!audio || typeof audio.play !== 'function') return true;
    try {
      await audio.play();
      this.blockedAudioPeers.delete(peerId);
      if (this.blockedAudioPeers.size === 0) {
        this.setAudioBlocked(false);
      }
      return true;
    } catch (e) {
      this.blockedAudioPeers.add(peerId);
      this.setAudioBlocked(true);
      return false;
    }
  }

  async resumeAllAudio() {
    if (this.audioContext && this.audioContext.state === 'suspended' && typeof this.audioContext.resume === 'function') {
      try {
        await this.audioContext.resume();
      } catch (e) {}
    }

    const entries = Object.entries(this.audioElements);
    if (entries.length === 0) {
      this.blockedAudioPeers.clear();
      this.setAudioBlocked(false);
      return true;
    }

    const results = await Promise.all(
      entries.map(([peerId, audio]) => this.tryPlayAudio(peerId, audio))
    );
    return results.every(Boolean);
  }

  async enableBackgroundSurvival() {
    const acquireWakeLock = async () => {
      if (this.destroyed || !('wakeLock' in navigator)) return;
      if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return;
      if (this.wakeLock && !this.wakeLock.released) return;
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.wakeLock = null;
        }, { once: true });
      } catch (e) {}
    };

    // Evitar bloqueo en Android si dejan pantalla encendida
    await acquireWakeLock();

    // Truco iOS Safari: Generar oscilador inaudible + MediaSession para que iOS no suspenda la app en el bolsillo
    if (this.audioContext) {
      try {
        const osc = this.audioContext.createOscillator();
        const gain = this.audioContext.createGain();
        gain.gain.value = 0.0001; // Prácticamente silencio absoluto
        osc.connect(gain);
        gain.connect(this.audioContext.destination);
        osc.start();
        this.keepAliveOscillator = osc;
      } catch (e) {}
    }

    if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: 'Pelotón en Ruta',
          artist: 'Intercomunicador Activo',
          album: 'Pelotón Voice'
        });
        navigator.mediaSession.playbackState = 'playing';
      } catch (e) {}
    }

    this._onVisibilityChange = () => {
      if (this.destroyed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (this.audioContext && this.audioContext.state === 'suspended') {
          this.audioContext.resume().catch(() => {});
        }
        acquireWakeLock();
      }
    };
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    this._onWindowOnline = () => {
      if (!this.destroyed) {
        this.handleNetworkOnline();
      }
    };
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', this._onWindowOnline);
    }
  }

  toggleMute() {
    this.isMuted = !this.isMuted;
    const track = this.localStream ? this.localStream.getAudioTracks()[0] : null;
    if (this.isMuted) {
      if (this.silenceTimer) {
        clearTimeout(this.silenceTimer);
        this.silenceTimer = null;
      }
      if (track) track.enabled = false;
      this.isSpeaking = false;
      if (this.onSpeakingChange) this.onSpeakingChange(false);
    } else if (track) {
      track.enabled = this.alwaysOpen ? true : this.isSpeaking;
    }
    return this.isMuted;
  }

  optimizeOpusSdp(sdp) {
    if (!sdp || typeof sdp !== 'string') return sdp;
    return sdp.replace(
      /useinbandfec=1/g,
      'useinbandfec=1;maxaveragebitrate=24000'
    );
  }

  generateSessionId() {
    return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  setPeerStatus(peerId, status) {
    if (!peerId) return;
    if (this.peerStatuses[peerId] !== status) {
      this.peerStatuses[peerId] = status;
      if (typeof this.onPeerStatusChange === 'function') {
        this.onPeerStatusChange(peerId, status);
      }
    }
  }

  getPeerStatus(peerId) {
    return this.peerStatuses[peerId] || 'connecting';
  }

  clearPeerTimers(peerId) {
    [
      this.reconnectTimers,
      this.disconnectGraceTimers,
      this.handshakeTimers,
      this.fallbackTimers
    ].forEach((timerMap) => {
      if (timerMap[peerId]) {
        clearTimeout(timerMap[peerId]);
        delete timerMap[peerId];
      }
    });
  }

  syncPeers(riderIds) {
    if (this.destroyed) return;
    this.hasReceivedRidersList = true;

    const active = new Set((riderIds || []).filter((id) => id && id !== this.myId));
    this.activeRiders = active;

    // Cerrar conexiones, timers y suscripciones de ciclistas que salieron de la sala
    const tracked = new Set([
      ...Object.keys(this.peers),
      ...Object.keys(this.subscribedSenders),
      ...Object.keys(this.reconnectTimers),
      ...Object.keys(this.disconnectGraceTimers),
      ...Object.keys(this.handshakeTimers),
      ...Object.keys(this.fallbackTimers)
    ]);

    tracked.forEach((peerId) => {
      if (!active.has(peerId)) {
        this.removePeer(peerId, true);
      }
    });

    // Suscribirse e iniciar conexión WebRTC determinista con compañeros activos
    active.forEach((peerId) => {
      this.subscribeToSender(peerId);
      if (this.myId < peerId && !this.peers[peerId] && !this.connectingPeers[peerId]) {
        this.connectToPeer(peerId, true);
      }
    });
  }

  createPeerConnection(peerId, sessionId) {
    const pc = new RTCPeerConnection(this.rtcConfig);
    pc._deferCandidates = false;
    pc._deferredCandidates = [];

    // Añadir pista local comprimida (Opus mono bajo bitrate para 3G/4G)
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));
    }

    // Recibir audio del compañero y enviarlo al DOM + auriculares Bluetooth
    pc.ontrack = (event) => {
      if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
        return;
      }
      let audio = this.audioElements[peerId];
      if (!audio) {
        if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
          audio = document.createElement('audio');
          if (typeof audio.setAttribute === 'function') {
            audio.setAttribute('playsinline', '');
          }
          const container = this.audioContainer
            || (typeof document.getElementById === 'function' ? document.getElementById('remote-audio-container') : null)
            || document.body;
          if (container && typeof container.appendChild === 'function') {
            container.appendChild(audio);
          }
        } else {
          audio = new Audio();
        }
        audio.autoplay = true;
        audio.playsInline = true;
        audio.muted = false;
        audio.volume = 1.0;
        this.audioElements[peerId] = audio;
      }

      const stream = (event.streams && event.streams[0])
        ? event.streams[0]
        : (typeof MediaStream !== 'undefined' ? new MediaStream([event.track]) : null);
      if (stream && audio.srcObject !== stream) {
        audio.srcObject = stream;
      }

      this.tryPlayAudio(peerId, audio);
      if (event.track) {
        event.track.onunmute = () => {
          if (!this.destroyed && this.audioElements[peerId] === audio) {
            this.tryPlayAudio(peerId, audio);
          }
        };
      }
    };

    // Enviar candidatos ICE con sessionId
    pc.onicecandidate = (event) => {
      if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
        return;
      }
      if (event.candidate) {
        const candidateJson = typeof event.candidate.toJSON === 'function'
          ? event.candidate.toJSON()
          : event.candidate;
        const payload = {
          ice: candidateJson,
          sessionId
        };
        if (pc._deferCandidates) {
          pc._deferredCandidates.push(payload);
        } else {
          this.db.ref(`signaling/${peerId}/${this.myId}/candidates`).push(payload);
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      this.handlePeerStateChange(peerId, pc, sessionId);
    };

    pc.onconnectionstatechange = () => {
      this.handlePeerStateChange(peerId, pc, sessionId);
    };

    return pc;
  }

  startHandshakeTimer(peerId, sessionId) {
    if (this.handshakeTimers[peerId]) {
      clearTimeout(this.handshakeTimers[peerId]);
    }
    this.handshakeTimers[peerId] = setTimeout(() => {
      delete this.handshakeTimers[peerId];
      if (this.destroyed || this.peerSessions[peerId] !== sessionId) return;

      const pc = this.peers[peerId];
      if (!pc) return;
      const state = pc.iceConnectionState;
      if (state !== 'connected' && state !== 'completed') {
        this.peerFailCounts[peerId] = (this.peerFailCounts[peerId] || 0) + 1;
        this.setPeerStatus(peerId, 'blocked_retrying');
        this.scheduleReconnect(peerId, 500, true);
      }
    }, 15000);
  }

  handlePeerStateChange(peerId, pc, sessionId) {
    if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
      return;
    }

    const iceState = pc.iceConnectionState;
    const connState = pc.connectionState;

    if (iceState === 'connected' || iceState === 'completed' || connState === 'connected') {
      this.clearPeerTimers(peerId);
      this.peerFailCounts[peerId] = 0;
      this.setPeerStatus(peerId, 'connected');

      if (typeof pc.getStats === 'function') {
        pc.getStats().then((stats) => {
          if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
            return;
          }
          let selectedPair = null;
          const candidates = {};
          stats.forEach((report) => {
            if (report.type === 'candidate-pair' && (report.selected || report.nominated) && report.state === 'succeeded') {
              selectedPair = report;
            } else if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
              candidates[report.id] = report;
            }
          });
          if (selectedPair) {
            const localCand = candidates[selectedPair.localCandidateId];
            const remoteCand = candidates[selectedPair.remoteCandidateId];
            if ((localCand && localCand.candidateType === 'relay') || (remoteCand && remoteCand.candidateType === 'relay')) {
              this.setPeerStatus(peerId, 'relay');
            }
          }
        }).catch(() => {});
      }

      const audio = this.audioElements[peerId];
      if (audio && audio.paused) {
        this.tryPlayAudio(peerId, audio);
      }
      return;
    }

    if (iceState === 'failed' || connState === 'failed') {
      if (this.disconnectGraceTimers[peerId]) {
        clearTimeout(this.disconnectGraceTimers[peerId]);
        delete this.disconnectGraceTimers[peerId];
      }
      this.peerFailCounts[peerId] = (this.peerFailCounts[peerId] || 0) + 1;
      this.setPeerStatus(peerId, 'blocked_retrying');
      this.scheduleReconnect(peerId, 1500);
      return;
    }

    if (iceState === 'disconnected') {
      this.setPeerStatus(peerId, 'reconnecting');
      // Margen de gracia de 5s para microcortes al cambiar de antena móvil
      if (!this.disconnectGraceTimers[peerId]) {
        this.disconnectGraceTimers[peerId] = setTimeout(() => {
          delete this.disconnectGraceTimers[peerId];
          if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
            return;
          }
          if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
            this.peerFailCounts[peerId] = (this.peerFailCounts[peerId] || 0) + 1;
            this.setPeerStatus(peerId, 'blocked_retrying');
            this.scheduleReconnect(peerId, 500);
          }
        }, 5000);
      }
    }
  }

  scheduleReconnect(peerId, delayMs = 1500, force = false) {
    if (this.destroyed || !peerId || peerId === this.myId) return;
    if (this.hasReceivedRidersList && !this.activeRiders.has(peerId)) return;

    if (this.reconnectTimers[peerId]) {
      if (!force) return;
      clearTimeout(this.reconnectTimers[peerId]);
    }

    this.reconnectTimers[peerId] = setTimeout(() => {
      delete this.reconnectTimers[peerId];
      if (this.destroyed) return;
      if (this.hasReceivedRidersList && !this.activeRiders.has(peerId)) return;

      if (this.myId > peerId) {
        this.requestPeerReconnect(peerId);
      } else {
        this.closePeerConnectionOnly(peerId);
        this.connectToPeer(peerId, true);
      }
    }, delayMs);
  }

  async requestPeerReconnect(peerId) {
    if (this.destroyed || !peerId || this.myId <= peerId) return;
    if (this.hasReceivedRidersList && !this.activeRiders.has(peerId)) return;

    const failedSession = this.peerSessions[peerId] || null;
    try {
      await this.db.ref(`signaling/${peerId}/${this.myId}/reconnect`).set({
        timestamp: Date.now(),
        fromSession: failedSession
      });
    } catch (e) {}

    if (this.fallbackTimers[peerId]) {
      clearTimeout(this.fallbackTimers[peerId]);
    }
    this.fallbackTimers[peerId] = setTimeout(() => {
      delete this.fallbackTimers[peerId];
      if (this.destroyed) return;
      if (this.hasReceivedRidersList && !this.activeRiders.has(peerId)) return;

      const pc = this.peers[peerId];
      const state = pc ? pc.iceConnectionState : 'closed';
      if (!pc || state === 'failed' || state === 'disconnected' || state === 'closed') {
        this.requestPeerReconnect(peerId);
      }
    }, 8000);
  }

  handleNetworkOnline() {
    if (this.destroyed) return;
    const targets = this.hasReceivedRidersList
      ? Array.from(this.activeRiders)
      : Object.keys(this.peers);

    targets.forEach((peerId) => {
      if (!peerId || peerId === this.myId) return;
      const pc = this.peers[peerId];
      const state = pc ? pc.iceConnectionState : 'closed';
      if (!pc || state === 'failed' || state === 'disconnected' || state === 'closed') {
        this.scheduleReconnect(peerId, 500, true);
      }
    });
  }

  async connectToPeer(peerId, isInitiator = true) {
    if (this.destroyed || !peerId || peerId === this.myId) return;

    // Respetar siempre la regla determinista myId < peerId para evitar colisiones (glare)
    if (isInitiator && this.myId > peerId) {
      await this.requestPeerReconnect(peerId);
      return;
    }

    if (this.connectingPeers[peerId] || this.peers[peerId]) return;

    this.connectingPeers[peerId] = true;
    const sessionId = this.generateSessionId();

    try {
      this.clearPeerTimers(peerId);
      this.pendingCandidates[peerId] = [];
      this.remoteDescReady[peerId] = false;
      this.peerSessions[peerId] = sessionId;
      this.setPeerStatus(peerId, (this.peerFailCounts[peerId] || 0) > 0 ? 'blocked_retrying' : 'connecting');
      this.subscribeToSender(peerId);

      // Limpiar nodos viejos antes de crear la nueva negociación
      try {
        await Promise.all([
          this.db.ref(`signaling/${peerId}/${this.myId}`).remove(),
          this.db.ref(`signaling/${this.myId}/${peerId}`).remove()
        ]);
      } catch (e) {}

      if (this.destroyed || this.peerSessions[peerId] !== sessionId) return;

      const pc = this.createPeerConnection(peerId, sessionId);
      pc._deferCandidates = true;
      this.peers[peerId] = pc;

      const offer = await pc.createOffer();
      if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
        return;
      }

      // Optimizar SDP para bajo ancho de banda (Opus 24 kbps estándar)
      offer.sdp = this.optimizeOpusSdp(offer.sdp);
      await pc.setLocalDescription(offer);
      if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
        return;
      }

      this.startHandshakeTimer(peerId, sessionId);

      await this.db.ref(`signaling/${peerId}/${this.myId}/offer`).set({
        type: offer.type,
        sdp: offer.sdp,
        sessionId
      });

      if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
        return;
      }

      pc._deferCandidates = false;
      if (pc._deferredCandidates.length > 0) {
        const queued = pc._deferredCandidates.splice(0);
        queued.forEach((payload) => {
          this.db.ref(`signaling/${peerId}/${this.myId}/candidates`).push(payload);
        });
      }
    } catch (e) {
      if (!this.destroyed && this.peerSessions[peerId] === sessionId) {
        this.scheduleReconnect(peerId, 2000);
      }
    } finally {
      this.connectingPeers[peerId] = false;
    }
  }

  async flushPendingCandidates(peerId, sessionId) {
    const pc = this.peers[peerId];
    if (this.destroyed || !pc || this.peerSessions[peerId] !== sessionId) return;

    const queue = this.pendingCandidates[peerId] || [];
    this.pendingCandidates[peerId] = [];

    for (const item of queue) {
      if (this.destroyed || this.peers[peerId] !== pc || this.peerSessions[peerId] !== sessionId) {
        return;
      }
      if (item.sessionId && item.sessionId !== sessionId) continue;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(item.ice));
      } catch (e) {}
    }
  }

  subscribeToSender(senderId) {
    if (this.destroyed || !senderId || senderId === this.myId) return;
    if (this.subscribedSenders[senderId]) return;

    const basePath = `signaling/${this.myId}/${senderId}`;
    const offerRef = this.db.ref(`${basePath}/offer`);
    const answerRef = this.db.ref(`${basePath}/answer`);
    const candidatesRef = this.db.ref(`${basePath}/candidates`);
    const reconnectRef = this.db.ref(`${basePath}/reconnect`);

    const offerCb = async (snapshot) => {
      const offer = snapshot.val();
      if (this.destroyed || !offer || !offer.sdp) return;

      const sessionId = offer.sessionId || ('legacy_' + offer.sdp.length);
      if (this.peerSessions[senderId] === sessionId && this.peers[senderId]) {
        return;
      }

      this.clearPeerTimers(senderId);
      this.closePeerConnectionOnly(senderId);

      // Conservar solo candidatos tempranos sin sessionId o de la nueva sesión
      const prevPending = this.pendingCandidates[senderId] || [];
      this.pendingCandidates[senderId] = prevPending.filter(
        (item) => !item.sessionId || item.sessionId === sessionId
      );

      this.peerSessions[senderId] = sessionId;
      this.remoteDescReady[senderId] = false;
      this.setPeerStatus(senderId, (this.peerFailCounts[senderId] || 0) > 0 ? 'blocked_retrying' : 'connecting');

      // Limpiar nodos viejos propios hacia el emisor antes de crear el nuevo PC
      try {
        await this.db.ref(`signaling/${senderId}/${this.myId}`).remove();
      } catch (e) {}

      if (this.destroyed || this.peerSessions[senderId] !== sessionId) return;

      const pc = this.createPeerConnection(senderId, sessionId);
      this.peers[senderId] = pc;

      try {
        await pc.setRemoteDescription(new RTCSessionDescription({
          type: offer.type || 'offer',
          sdp: offer.sdp
        }));
        if (this.destroyed || this.peers[senderId] !== pc || this.peerSessions[senderId] !== sessionId) {
          return;
        }

        this.remoteDescReady[senderId] = true;
        await this.flushPendingCandidates(senderId, sessionId);

        if (this.destroyed || this.peers[senderId] !== pc || this.peerSessions[senderId] !== sessionId) {
          return;
        }

        const answer = await pc.createAnswer();
        if (this.destroyed || this.peers[senderId] !== pc || this.peerSessions[senderId] !== sessionId) {
          return;
        }

        answer.sdp = this.optimizeOpusSdp(answer.sdp);
        await pc.setLocalDescription(answer);
        if (this.destroyed || this.peers[senderId] !== pc || this.peerSessions[senderId] !== sessionId) {
          return;
        }

        this.startHandshakeTimer(senderId, sessionId);

        await this.db.ref(`signaling/${senderId}/${this.myId}/answer`).set({
          type: answer.type,
          sdp: answer.sdp,
          sessionId
        });
      } catch (e) {
        if (this.peers[senderId] === pc && this.peerSessions[senderId] === sessionId && !this.destroyed) {
          this.scheduleReconnect(senderId, 2000);
        }
      }
    };

    const answerCb = async (snapshot) => {
      const answer = snapshot.val();
      if (this.destroyed || !answer || !answer.sdp) return;

      const pc = this.peers[senderId];
      const sessionId = this.peerSessions[senderId];
      if (!pc || !sessionId) return;
      if (answer.sessionId && answer.sessionId !== sessionId) return;
      if (pc.signalingState !== 'have-local-offer') return;
      if (this.remoteDescReady[senderId] || this.settingRemoteDesc[senderId] === sessionId) return;

      this.settingRemoteDesc[senderId] = sessionId;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription({
          type: answer.type || 'answer',
          sdp: answer.sdp
        }));
        if (this.destroyed || this.peers[senderId] !== pc || this.peerSessions[senderId] !== sessionId) {
          return;
        }

        this.remoteDescReady[senderId] = true;
        await this.flushPendingCandidates(senderId, sessionId);
      } catch (e) {
        if (this.peers[senderId] === pc && this.peerSessions[senderId] === sessionId && !this.destroyed) {
          this.scheduleReconnect(senderId, 2000);
        }
      } finally {
        if (this.settingRemoteDesc[senderId] === sessionId) {
          delete this.settingRemoteDesc[senderId];
        }
      }
    };

    const candidatesCb = async (snapshot) => {
      if (this.destroyed) return;
      const data = snapshot.val();
      if (!data) return;

      const ice = data.ice || data;
      const candSessionId = data.sessionId || null;
      const currentSessionId = this.peerSessions[senderId];

      if (candSessionId && currentSessionId && candSessionId !== currentSessionId) {
        return;
      }

      const pc = this.peers[senderId];
      if (this.remoteDescReady[senderId] && pc) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(ice));
        } catch (e) {}
      } else {
        if (!this.pendingCandidates[senderId]) {
          this.pendingCandidates[senderId] = [];
        }
        this.pendingCandidates[senderId].push({ ice, sessionId: candSessionId });
      }
    };

    const reconnectCb = (snapshot) => {
      if (this.destroyed) return;
      const req = snapshot.val();
      if (!req) return;
      if (this.myId >= senderId) return;
      if (this.connectingPeers[senderId]) return;

      const currentSession = this.peerSessions[senderId];
      if (!req.fromSession || req.fromSession === currentSession) {
        this.scheduleReconnect(senderId, 200, true);
      }
    };

    this.subscribedSenders[senderId] = {
      offerRef,
      offerCb,
      answerRef,
      answerCb,
      candidatesRef,
      candidatesCb,
      reconnectRef,
      reconnectCb
    };

    offerRef.on('value', offerCb);
    answerRef.on('value', answerCb);
    candidatesRef.on('child_added', candidatesCb);
    reconnectRef.on('value', reconnectCb);
  }

  listenSignaling() {
    this.mySigRef = this.db.ref(`signaling/${this.myId}`);
    this.mySigChildAddedCb = (snapshot) => {
      if (this.destroyed) return;
      const senderId = snapshot.key;
      if (senderId && senderId !== this.myId) {
        this.subscribeToSender(senderId);
      }
    };
    this.mySigRef.on('child_added', this.mySigChildAddedCb);
  }

  closePeerConnectionOnly(peerId) {
    if (this.peers[peerId]) {
      try {
        this.peers[peerId].onicecandidate = null;
        this.peers[peerId].ontrack = null;
        this.peers[peerId].oniceconnectionstatechange = null;
        this.peers[peerId].onconnectionstatechange = null;
        this.peers[peerId].close();
      } catch (e) {}
      delete this.peers[peerId];
    }
    this.remoteDescReady[peerId] = false;
    delete this.settingRemoteDesc[peerId];
  }

  removePeer(peerId, fullCleanup = false) {
    this.clearPeerTimers(peerId);
    this.closePeerConnectionOnly(peerId);
    delete this.connectingPeers[peerId];
    delete this.pendingCandidates[peerId];

    if (this.audioElements[peerId]) {
      try {
        if (typeof this.audioElements[peerId].pause === 'function') {
          this.audioElements[peerId].pause();
        }
        this.audioElements[peerId].srcObject = null;
        if (typeof this.audioElements[peerId].remove === 'function') {
          this.audioElements[peerId].remove();
        }
      } catch (e) {}
      delete this.audioElements[peerId];
    }

    this.blockedAudioPeers.delete(peerId);
    if (this.blockedAudioPeers.size === 0) {
      this.setAudioBlocked(false);
    }

    if (fullCleanup) {
      delete this.peerSessions[peerId];
      delete this.peerStatuses[peerId];
      delete this.peerFailCounts[peerId];

      const sub = this.subscribedSenders[peerId];
      if (sub) {
        try {
          sub.offerRef.off('value', sub.offerCb);
          sub.answerRef.off('value', sub.answerCb);
          sub.candidatesRef.off('child_added', sub.candidatesCb);
          sub.reconnectRef.off('value', sub.reconnectCb);
        } catch (e) {}
        delete this.subscribedSenders[peerId];
      }
      try {
        this.db.ref(`signaling/${peerId}/${this.myId}`).remove();
        this.db.ref(`signaling/${this.myId}/${peerId}`).remove();
      } catch (e) {}
    }
  }

  destroy() {
    this.destroyed = true;

    if (this.vadRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.vadRafId);
      this.vadRafId = null;
    }
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.turnRefreshTimer) {
      clearInterval(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }

    if (this._onVisibilityChange && typeof document !== 'undefined' && document.removeEventListener) {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
      this._onVisibilityChange = null;
    }
    if (this._onWindowOnline && typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('online', this._onWindowOnline);
      this._onWindowOnline = null;
    }

    const allPeerIds = new Set([
      ...Object.keys(this.peers),
      ...Object.keys(this.subscribedSenders),
      ...Object.keys(this.reconnectTimers),
      ...Object.keys(this.disconnectGraceTimers),
      ...Object.keys(this.handshakeTimers),
      ...Object.keys(this.fallbackTimers)
    ]);
    allPeerIds.forEach((id) => this.removePeer(id, true));

    this.activeRiders.clear();
    this.blockedAudioPeers.clear();
    this.setAudioBlocked(false);
    this._vadCheckFn = null;

    if (this.mySigRef && this.mySigChildAddedCb) {
      try {
        this.mySigRef.off('child_added', this.mySigChildAddedCb);
      } catch (e) {}
      this.mySigChildAddedCb = null;
      this.mySigRef = null;
    }

    if (this.vadSourceNode) {
      try {
        this.vadSourceNode.disconnect();
      } catch (e) {}
      this.vadSourceNode = null;
    }
    this.vadFilterIn = null;
    this.vadAnalyser = null;

    if (this.keepAliveOscillator) {
      try {
        this.keepAliveOscillator.stop();
        this.keepAliveOscillator.disconnect();
      } catch (e) {}
      this.keepAliveOscillator = null;
    }

    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }

    if (this.audioContext) {
      try {
        this.audioContext.close();
      } catch (e) {}
      this.audioContext = null;
    }

    if (this.wakeLock) {
      try {
        this.wakeLock.release();
      } catch (e) {}
      this.wakeLock = null;
    }

    try {
      this.db.ref(`signaling/${this.myId}`).off();
      this.db.ref(`signaling/${this.myId}`).remove();
    } catch (e) {}
  }
}