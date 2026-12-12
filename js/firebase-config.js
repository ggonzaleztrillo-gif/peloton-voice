// Credenciales reales de tu proyecto peloton-voice
const firebaseConfig = {
  apiKey: "AIzaSyDzhox-pTc1xNX4yEcVpmV2ZMjZRE7zm2A",
  authDomain: "peloton-voice.firebaseapp.com",
  databaseURL: "https://peloton-voice-default-rtdb.firebaseio.com",
  projectId: "peloton-voice",
  storageBucket: "peloton-voice.firebasestorage.app",
  messagingSenderId: "67994042768",
  appId: "1:67994042768:web:7ed298766bfe7700b2b315"
};

// Inicializar Firebase
firebase.initializeApp(firebaseConfig);
const db = firebase.database();

// Contraseña maestra para que SOLO TÚ puedas cambiar la clave del grupo (cámbiala si deseas)
const ADMIN_MASTER_PASSWORD = "ADMIN_PELOTON_2026";