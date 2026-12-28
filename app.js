'use strict';

var express = require('express');
var passport = require('passport');
var jwt = require('jsonwebtoken');
var JwtStrategy = require('passport-jwt').Strategy
var ExtractJwt = require('passport-jwt').ExtractJwt

var bodyParser = require('body-parser');
var { safePath, isDbError, errSummary } = require('./utils/logSafe');

var routes = require('./routes/index');
var routes_mongooseim = require('./routes/mongooseim')
var routes_admin = require('./routes/admin');
var routes_ai = require('./routes/ai');

var app = express();
app.disable('x-powered-by');
// Behind a single ALB hop - lets req.ip (used by the admin login rate limiter) see the client.
app.set('trust proxy', 1);



app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: false }));



// Stateless JWT auth: no sessions. Every passport.authenticate call passes { session: false };
// passport >= 0.6 otherwise tries to start a login session and fails without express-session.
app.use(passport.initialize());

app.use('/', routes);
app.use('/mongooseim/', routes_mongooseim);
app.use('/admin/', routes_admin);
app.use('/ai/', routes_ai);

var passportUtil = require('./utils/passport');

var opts = {}
opts.jwtFromRequest = ExtractJwt.fromAuthHeaderAsBearerToken();
opts.secretOrKey = require('./utils/config').secret;
// Only access tokens carry this audience. Refresh tokens, chat passwords and jewel codes are
// signed with the same secret but must not authenticate API requests.
opts.audience = 'access';

passport.use(new JwtStrategy(opts, passportUtil.verifyPayload));

var adminSecret = require('./utils/config').adminSecret;

if (adminSecret) {
  passport.use('admin-jwt', new JwtStrategy({
    jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
    secretOrKey: adminSecret,
    audience: 'admin'
  }, passportUtil.verifyAdminPayload));
}

passport.serializeUser(passportUtil.serializeUser);
passport.deserializeUser(passportUtil.deserializeUser);

// catch 404 and forward to error handler

app.use(function(req, res, next) {
  var err = new Error('Not Found');
  err.status = 404;
  next(err);
});


// error handler
// Logs and replies never carry the query string, token-like path segments, or a DB error's
// message (Knex puts the SQL and its bound values in it) - see utils/logSafe.js.
app.use(function(err, req, res, next) {
  var status = err.status || 500;
  res.status(status);
  if (status !== 404)
    console.error(`${req.method} ${safePath(req.originalUrl)} -> ${status}: ${errSummary(err)}`);
  res.json({ error: true, message: isDbError(err) ? 'Internal Server Error' : err.message });
});

module.exports = app;
