class PelotonAudioEngine {
  constructor(db, myId, onSpeakingChange, onLevelUpdate) {
    this.db = db;
    this.myId = myId;
    this.onSpeakingChange = onSpeakingChange;
    this.onLevelUpdate = onLevelUpdate;

    this.localStream = null;
    this.peers = {}; // { peerId: RTCPeerConnection }
    this.audioElements = {}; // { peerId: HTMLAudioElement }
    this.isMuted = false;
    this.isSpeaking = false;
    this.audioContext = null;
    this.wakeLock = null;

    // Servidores STUN públicos gratuitos de Google + Metered para redes 3G/4G/5G
    this.rtcConfig = {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' }
      ],
      iceCandidatePoolSize: 5
    };
  }

  async init() {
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

    // 2. Activar detección de voz (VAD) para ahorrar batería/datos en 3G y filtrar viento
    this.setupVAD();

    // 3. Mantener audio activo en segundo plano (Crucial para iPhone en el bolsillo)
    this.enableBackgroundSurvival();

    // 4. Escuchar señalización WebRTC en Firebase
    this.listenSignaling();
  }

  setupVAD() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new AudioCtx();
    const source = this.audioContext.createMediaStreamSource(this.localStream);
    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    const track = this.localStream.getAudioTracks()[0];
    let silenceTimer = null;

    const checkVolume = () => {
      if (!this.localStream) return;
      analyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length;

      // Actualizar barra visual
      const level = Math.min(100, Math.round((avg / 65) * 100));
      if (this.onLevelUpdate) this.onLevelUpdate(this.isMuted ? 0 : level);

      // Umbral de voz (evita transmitir ruido suave de viento)
      const threshold = 18;
      if (!this.isMuted && avg > threshold) {
        clearTimeout(silenceTimer);
        if (!this.isSpeaking) {
          this.isSpeaking = true;
          track.enabled = true;
          this.onSpeakingChange(true);
        }
      } else if (this.isSpeaking) {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          this.isSpeaking = false;
          track.enabled = false;
          this.onSpeakingChange(false);
        }, 700); // Mantiene 0.7s extra para no cortar finales de frase
      } else {
        track.enabled = false;
      }

      requestAnimationFrame(checkVolume);
    };
    checkVolume();
  }

  async enableBackgroundSurvival() {
    // Evitar bloqueo en Android si dejan pantalla encendida
    if ('wakeLock' in navigator) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
      } catch (e) {}
    }

    // Truco iOS Safari: Generar oscilador inaudible + MediaSession para que iOS no suspenda la app en el bolsillo
    if (this.audioContext) {
      const osc = this.audioContext.createOscillator();
      const gain = this.audioContext.createGain();
      gain.gain.value = 0.0001; // Prácticamente silencio absoluto
      osc.connect(gain);
      gain.connect(this.audioContext.destination);
      osc.start();
    }

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Pelotón en Ruta',
        artist: 'Intercomunicador Activo',
        album: 'Pelotón Voice'
      });
      navigator.mediaSession.playbackState = 'playing';
    }
  }

  toggleMute() {
    this.isMuted = !this.isMuted;
    const track = this.localStream.getAudioTracks()[0];
    if (this.isMuted) {
      track.enabled = false;
      this.isSpeaking = false;
      this.onSpeakingChange(false);
    }
    return this.isMuted;
  }

  async connectToPeer(peerId, isInitiator) {
    if (this.peers[peerId] || peerId === this.myId) return;

    const pc = new RTCPeerConnection(this.rtcConfig);
    this.peers[peerId] = pc;

    // Añadir pista local comprimida (Opus mono bajo bitrate para 3G/4G)
    this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));

    // Recibir audio del compañero y enviarlo a los auriculares Bluetooth
    pc.ontrack = (event) => {
      let audio = this.audioElements[peerId];
      if (!audio) {
        audio = new Audio();
        audio.autoplay = true;
        audio.playsInline = true;
        this.audioElements[peerId] = audio;
      }
      audio.srcObject = event.streams[0];
      audio.play().catch(() => {});
    };

    // Enviar candidatos ICE
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.db.ref(`signaling/${peerId}/${this.myId}/candidates`).push(event.candidate.toJSON());
      }
    };

    // Reconexión automática si cae 3G/4G
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
        this.removePeer(peerId);
        setTimeout(() => this.connectToPeer(peerId, true), 3000);
      }
    };

    if (isInitiator) {
      const offer = await pc.createOffer();
      // Optimizar SDP para bajo ancho de banda (20 kbps Opus)
      offer.sdp = offer.sdp.replace('useinbandfec=1', 'useinbandfec=1; maxaveragebitrate=20000');
      await pc.setLocalDescription(offer);
      await this.db.ref(`signaling/${peerId}/${this.myId}/offer`).set({
        type: offer.type,
        sdp: offer.sdp
      });
    }
  }

  listenSignaling() {
    const mySigRef = this.db.ref(`signaling/${this.myId}`);

    mySigRef.on('child_added', async (snapshot) => {
      const senderId = snapshot.key;
      const data = snapshot.val();
      if (!data) return;

      if (data.offer) {
        await this.connectToPeer(senderId, false);
        const pc = this.peers[senderId];
        await pc.setRemoteDescription(new RTCSessionDescription(data.offer));
        const answer = await pc.createAnswer();
        answer.sdp = answer.sdp.replace('useinbandfec=1', 'useinbandfec=1; maxaveragebitrate=20000');
        await pc.setLocalDescription(answer);
        await this.db.ref(`signaling/${senderId}/${this.myId}/answer`).set({
          type: answer.type,
          sdp: answer.sdp
        });
      }
    });

    mySigRef.on('child_changed', async (snapshot) => {
      const senderId = snapshot.key;
      const data = snapshot.val();
      const pc = this.peers[senderId];
      if (!pc || !data) return;

      if (data.answer && !pc.currentRemoteDescription) {
        await pc.setRemoteDescription(new RTCSessionDescription(data.answer));
      }

      if (data.candidates) {
        Object.values(data.candidates).forEach(async (cand) => {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch (e) {}
        });
      }
    });
  }

  removePeer(peerId) {
    if (this.peers[peerId]) {
      this.peers[peerId].close();
      delete this.peers[peerId];
    }
    if (this.audioElements[peerId]) {
      this.audioElements[peerId].srcObject = null;
      delete this.audioElements[peerId];
    }
  }

  destroy() {
    Object.keys(this.peers).forEach((id) => this.removePeer(id));
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }
    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }
    if (this.wakeLock) {
      this.wakeLock.release();
      this.wakeLock = null;
    }
    this.db.ref(`signaling/${this.myId}`).off();
    this.db.ref(`signaling/${this.myId}`).remove();
  }
}