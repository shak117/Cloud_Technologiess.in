// Cloud Technologiess - Client API Configuration
// This enables automatic switching between local development, deployed Render API, and GitHub Pages.

(function() {
  const isLocalFile = window.location.protocol === 'file:';
  const isSeparateDevPort = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
                            ['3000', '5500', '8080'].includes(window.location.port);

  // Configurable backend URL. On production, update this or set window.CLOUD_API_OVERRIDE
  const PRODUCTION_API_URL = window.CLOUD_API_OVERRIDE || '';

  window.CLOUD_CONFIG = {
    // Use same-origin by default when served by Express (dev/prod); fallback to :5000 for file:// or static dev servers
    apiUrl: (isLocalFile || isSeparateDevPort) ? 'http://localhost:5000' : (PRODUCTION_API_URL || ''),
    brand: {
      name: 'Cloud Technologiess',
      tagline: 'Building Digital Solutions That Help Businesses Grow',
      phone: '+91 8830464841',
      whatsapp: '8830464841',
      email: 'technologiescloud97@gmail.com',
      location: 'Satara, Maharashtra | Serving Businesses Across India'
    }
  };
})();
