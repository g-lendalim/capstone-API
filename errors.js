// Every error response has the same shape:
//   { "error": "Human readable message", "code": "machine_readable_code", ...extra }
// `error` stays a plain string so the web app's existing error display keeps
// working; clients should branch on `code`, never on the message text.
function sendError(res, status, code, message, extra = {}) {
  return res.status(status).json({ error: message, code, ...extra });
}

// Postgres errors caused by the request rather than the server.
const CLIENT_DB_ERRORS = {
  23505: [409, "already_exists", "Already exists"], // unique_violation (e.g. a second safety plan)
  23514: [400, "out_of_range", "Value out of range"], // check_violation
  "22P02": [400, "invalid_value", "Invalid value"], // invalid_text_representation
};

// Never send database error details to the client; they can reveal schema.
function dbFail(res, label, err) {
  const clientError = CLIENT_DB_ERRORS[err.code];
  if (clientError) {
    return sendError(res, ...clientError);
  }
  console.error(`${label}:`, err.message);
  return sendError(res, 500, "internal_error", `${label} failed`);
}

module.exports = { sendError, dbFail };
