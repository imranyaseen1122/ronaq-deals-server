// Vercel serverless entry point.
//
// The Express app lives in app.js and is exported there; Vercel runs this
// file as a serverless function for every route (see vercel.json). The
// normal `npm start` flow (server.js) is untouched and still works on
// Render, Koyeb, or a local Node host.
const app = require('../app');

module.exports = app;
