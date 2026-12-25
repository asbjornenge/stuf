// Preloaded into the server under test: sends Stripe API calls to a local fake.
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

https.request = (options, cb) => {
  if (options.host !== 'api.stripe.com') throw new Error(`Unexpected request to ${options.host}`);
  const req = http.request({ ...options, protocol: 'http:', host: '127.0.0.1', port: process.env.FAKE_STRIPE_PORT, agent: undefined }, cb);
  // The Stripe SDK waits for the TLS handshake before it sends the body.
  req.prependOnceListener('socket', socket => socket.once('connect', () => socket.emit('secureConnect')));
  return req;
};
syncBuiltinESMExports();
