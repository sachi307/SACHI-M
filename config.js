
'use strict';

const prefix = process.env.PREFIX || '.';

module.exports = {
  botName: process.env.BOT_NAME || 'SACHI-M',
  prefix,
  ownerNumber: String(process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
  pairingNumber: String(process.env.PAIRING_NUMBER || '').replace(/\D/g, ''),
  authDir: process.env.AUTH_DIR || './session',
  logLevel: process.env.LOG_LEVEL || 'silent',
};
