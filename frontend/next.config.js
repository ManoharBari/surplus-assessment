/** Browser calls /api/* on the Next server, which proxies to the NestJS API (no CORS needed).
 *  BACKEND_URL is read at BUILD time (rewrites are baked into the routes manifest). */
module.exports = {
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${process.env.BACKEND_URL || 'http://localhost:3000'}/:path*` }];
  },
};
