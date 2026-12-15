# Pelotón Voice

Intercomunicador de voz grupal (PWA) para salidas en bicicleta de carretera con auriculares Bluetooth y conexión móvil (3G/4G/5G), pensado para grupos de hasta 10 ciclistas.

---

## Arquitectura y funcionamiento

- **Frontend estático PWA (`index.html`, `css/styles.css`, `js/`):** Sin compiladores ni dependencias de build; instalable en iPhone y Android mediante `manifest.json` y `sw.js`.
- **Señalización y presencia (`js/firebase-config.js`, `js/app.js`):** Usa Firebase Realtime Database para validar la clave de salida (`config/room_pin`), mostrar quién está conectado/hablando y coordinar el intercambio WebRTC (`offer`, `answer`, `candidates`, `reconnect`).
- **Motor de audio WebRTC (`js/audio-engine.js`):**
  - **VAD + Opus DTX (`usedtx=1`, `maxaveragebitrate=20000`):** Solo transmite audio cuando detecta voz por encima del umbral anti-viento, manteniendo 700 ms al final de la frase para no cortarla.
  - **Señalización libre de carreras (`sessionId` + cola ICE):** Suscripción por sub-rutas de Firebase y almacenamiento en cola de candidatos ICE que lleguen antes de completar `setRemoteDescription`.
  - **Reconexión asimétrica sin colisiones (*glare*):** Siempre inicia la oferta el ciclista con `myId < peerId`; si falla el otro extremo, envía una señal `reconnect` al iniciador en lugar de crear dos ofertas simultáneas. Incluye un periodo de gracia de 5 s para microcortes al cambiar de antena móvil, *watchdog* de handshake (15 s) y recuperación automática al volver la red.
  - **Limpieza automática (`syncPeers`):** Cierra conexiones WebRTC, elementos `<audio>` y listeners cuando un compañero sale de la ruta.
  - **Supervivencia en segundo plano:** `WakeLock` en Android y oscilador inaudible + `MediaSession` en iOS Safari.

---

## Configurar Cloudflare Realtime TURN gratis (1 TB/mes)

En redes móviles con **CGNAT / NAT simétrico**, las conexiones directas P2P con STUN pueden fallar y dejar a algunos ciclistas sin escucharse. Añadir **Cloudflare Realtime TURN** resuelve ese problema actuando como puente de respaldo (incluyendo puerto 443 con TLS) con **1.000 GB gratuitos al mes** (para audio a 20 kbps con VAD alcanza para miles de horas de ruta).

> Por seguridad, las credenciales `TURN_KEY_ID` y `TURN_KEY_API_TOKEN` **nunca** deben ir en el navegador. El directorio [`cloudflare-turn-worker/`](./cloudflare-turn-worker) incluye un Cloudflare Worker gratuito (100.000 peticiones/día gratis) que valida la clave del grupo y genera credenciales temporales para los ciclistas.

### Paso 1: Crear la TURN Key en Cloudflare

1. Entra al panel de Cloudflare (`dash.cloudflare.com`) con una cuenta gratuita.
2. En el menú lateral ve a **Realtime → TURN Server** (o **Calls → TURN**).
3. Pulsa **Create a TURN key** (o **Add TURN key**) con un nombre como `peloton-voice`.
4. Copia y guarda en un lugar seguro:
   - **TURN Key ID** (`uid`)
   - **TURN Key API Token** (`secret`, solo se muestra una vez)

### Paso 2: Desplegar el Cloudflare Worker

#### Opción A: Usando Wrangler CLI (recomendada)

Desde la carpeta `cloudflare-turn-worker/`:

```bash
cd cloudflare-turn-worker
npx wrangler login
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
npx wrangler deploy
```

Al terminar, Wrangler mostrará la URL pública del Worker, por ejemplo:
`https://peloton-turn-credentials.tu-subdominio.workers.dev`

#### Opción B: Desde el Dashboard web de Cloudflare (sin terminal)

1. Ve a **Workers & Pages → Create → Create Worker**.
2. Pega el contenido de [`cloudflare-turn-worker/worker.js`](./cloudflare-turn-worker/worker.js) y pulsa **Deploy**.
3. Ve a **Settings → Variables and Secrets** del Worker y añade:
   - **Secret:** `TURN_KEY_ID` = tu Key ID
   - **Secret:** `TURN_KEY_API_TOKEN` = tu API Token
   - **Variable:** `FIREBASE_DB_URL` = `https://peloton-voice-default-rtdb.firebaseio.com` (o `REQUIRED_PIN` si prefieres una clave fija)
   - **Variable:** `TURN_TTL` = `43200` (12 horas)
   - **Variable:** `ALLOWED_ORIGIN` = `*` (o el dominio exacto donde alojes la PWA)

### Paso 3: Enlazar el Worker en la aplicación web

Tienes dos formas (elige una):

1. **En el código (`js/turn-config.js`):**
   Edita `credentialsEndpoint` en [`js/turn-config.js`](./js/turn-config.js):
   ```js
   credentialsEndpoint: "https://peloton-turn-credentials.tu-subdominio.workers.dev/turn-credentials",
   ```
2. **Sin redesplegar la web (desde Firebase):**
   Añade el nodo `config/turn_endpoint` en tu Firebase Realtime Database con la URL `/turn-credentials` de tu Worker. La app lo leerá automáticamente al unirse a la sala.

> Mientras `credentialsEndpoint` esté vacío, la aplicación funcionará con los servidores STUN gratuitos de Cloudflare (`stun.cloudflare.com`) y Google. Cuando el Worker esté conectado, el indicador superior mostrará **`Señal Conectada · TURN`**.

### Paso 4: Verificar que el relé TURN funciona

1. Comprueba que el Worker responde:
   - `GET https://<tu-worker>.workers.dev/health` debe devolver `{"ok":true,"service":"peloton-turn-credentials","configured":true}`.
2. Para forzar temporalmente el tráfico a través del servidor TURN y comprobar que el audio viaja por relé:
   - Cambia `forceRelay: true` en [`js/turn-config.js`](./js/turn-config.js), únete desde dos móviles con datos 4G/5G y verifica que se escucha el audio.
   - Después vuelve a poner `forceRelay: false` para que las conexiones directas P2P sigan yendo sin intermediario y TURN solo actúe cuando el NAT móvil lo requiera.
