const { createHash } = require('crypto');

module.exports = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32).toUpperCase();
