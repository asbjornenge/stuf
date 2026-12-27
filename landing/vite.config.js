export default {
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: ['index.html', 'agents/index.html', 'agents/buy/index.html', 'agents/key/index.html', 'withdraw/index.html', 'terms/index.html', 'privacy/index.html'],
    },
  },
  server: {
    host: '0.0.0.0',
    allowedHosts: true
  },
}
