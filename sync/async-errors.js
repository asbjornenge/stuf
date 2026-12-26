// Express 4 does not look at what a handler returns. If an async handler
// rejects, say on a database error, nobody catches it, and Node then ends the
// process: one bad request would take the server down for everyone. This hands
// the error to Express' error handling instead. Import before using express.
import Layer from 'express/lib/router/layer.js';

const { handle_request: handleRequest } = Layer.prototype;

Layer.prototype.handle_request = function (req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return handleRequest.call(this, req, res, next);
  try {
    const result = fn(req, res, next);
    if (typeof result?.catch === 'function') result.catch(err => next(err || new Error('Rejected without a reason')));
  } catch (err) {
    next(err);
  }
};
