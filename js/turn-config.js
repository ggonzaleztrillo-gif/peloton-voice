// Configuración de Cloudflare Realtime TURN para Pelotón Voice.
// Si credentialsEndpoint está vacío, la app funcionará usando servidores STUN gratuitos
// (incluyendo stun.cloudflare.com) hasta que despliegues el Worker incluido en
// cloudflare-turn-worker/ y pegues aquí su URL (ej. "https://peloton-turn-credentials.tu-subdominio.workers.dev/turn-credentials").
const CLOUDFLARE_TURN_CONFIG = {
  // URL del Cloudflare Worker que genera credenciales TURN temporales
  credentialsEndpoint: "",

  // Opcional: credenciales TURN estáticas para pruebas puntuales
  // (No recomendado en producción porque caducan o quedan expuestas en el cliente)
  staticIceServers: [],

  // Tiempo máximo de espera al solicitar credenciales TURN (ms) antes de usar STUN
  fetchTimeoutMs: 4000,

  // Intervalo de renovación automática de credenciales en ruta (6 horas)
  refreshIntervalMs: 6 * 60 * 60 * 1000,

  // Cambiar a true solo para depurar que el tráfico pasa obligatoriamente por TURN relay
  forceRelay: false
};
