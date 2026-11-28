{
  "name": "Agentcy Firebase Auth Setup",
  "description": "Free Firebase Auth config for Google OAuth + lead magnet delivery",
  "version": "1.0.0",
  "setup_steps": [
    "1. Go to https://console.firebase.google.com/",
    "2. Create project: 'agentcy-optin' (or your choice)",
    "3. Authentication → Sign-in method → Enable 'Google'",
    "4. Add authorized domain: your-netlify-site.netlify.app (and localhost for testing)",
    "5. Project settings → General → Your apps → Web app (</>)",
    "6. Copy firebaseConfig object",
    "7. Paste into forms below (replace placeholder)",
    "8. In Make: Add Firebase Auth webhook trigger OR use the onAuthStateChanged listener in forms to call Make webhook"
  ],
  "firebase_config_template": {
    "apiKey": "YOUR_API_KEY",
    "authDomain": "YOUR_PROJECT.firebaseapp.com",
    "projectId": "YOUR_PROJECT_ID",
    "storageBucket": "YOUR_PROJECT.appspot.com",
    "messagingSenderId": "YOUR_SENDER_ID",
    "appId": "YOUR_APP_ID"
  },
  "free_tier_limits": {
    "monthly_active_users": 10000,
    "auth_operations": "unlimited",
    "google_oauth": "included"
  },
  "make_integration": {
    "webhook_endpoint": "https://hook.eu1.make.com/YOUR_WEBHOOK_ID",
    "payload": {
      "uid": "user.uid",
      "email": "user.email",
      "name": "user.displayName",
      "photoURL": "user.photoURL",
      "emailVerified": "user.emailVerified",
      "provider": "google.com",
      "timestamp": "new Date().toISOString()",
      "segment": "from URL param or form",
      "lead_magnet": "from URL param or form",
      "consent": "Google OAuth = explicit consent per POPIA",
      "consent_basis": "OAuth Consent"
    }
  }
}