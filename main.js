'use strict';

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const config = require('./config');

let starting = false;
let reconnectTimer = null;

function getMessageText(message) {
  if (!message) return '';

  const m = message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message || message;

  return m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId || '';
}

function normalizeNumber(value) {
  return String(value || '').replace(/\D/g, '');
}

function isOwnerMessage(message) {
  const remoteJid = message.key?.remoteJid || '';
  const senderJid = message.key?.participant || remoteJid;

  const senderNumber = normalizeNumber(
    senderJid.split('@')[0].split(':')[0]
  );

  return Boolean(
    config.ownerNumber &&
    senderNumber === config.ownerNumber
  );
}

async function startBot() {
  if (starting) return;

  starting = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState(config.authDir);

    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: config.logLevel }),
      auth: state,
      browser: ['SACHI-M', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    if (!state.creds.registered && config.pairingNumber) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(
            config.pairingNumber
          );

          console.log('\n================================');
          console.log('SACHI-M PAIRING CODE:', code);
          console.log('WhatsApp > Linked Devices > Link with phone number');
          console.log('================================\n');

        } catch (error) {
          console.error('Pairing code error:', error.message || error);
        }
      }, 2500);

    } else if (!state.creds.registered) {
      console.log(
        'PAIRING_NUMBER is not set. Add your WhatsApp number to Railway Variables.'
      );
    }

    sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {

      if (connection === 'connecting') {
        console.log('SACHI-M connecting...');
      }

      if (connection === 'open') {
        console.log('SACHI-M connected successfully.');
        starting = false;
      }

      if (connection === 'close') {
        starting = false;

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            'WhatsApp session logged out. Remove the old session and pair again.'
          );
          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot().catch(err =>
              console.error('Reconnect error:', err)
            );
          }, 5000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {

      if (type !== 'notify') return;

      for (const message of messages) {
        try {
          if (!message.message || message.key?.fromMe) continue;

          const chat = message.key.remoteJid;

          if (!chat || chat === 'status@broadcast') continue;

          const text = getMessageText(message.message).trim();

          if (!text.startsWith(config.prefix)) continue;
          if (!isOwnerMessage(message)) continue;

          const [command, ...args] =
            text.slice(config.prefix.length).trim().split(/\s+/);

          const cmd = (command || '').toLowerCase();

          const reply = (body) =>
            sock.sendMessage(
              chat,
              { text: body },
              { quoted: message }
            );

          switch (cmd) {

            case 'menu':
            case 'help':

              await reply(
                `╭━━〔 *SACHI-M BOT* 〕━━╮\n` +
                `┃\n` +
                `┃  ${config.prefix}menu  - Commands\n` +
                `┃  ${config.prefix}ping  - Check response\n` +
                `┃  ${config.prefix}alive - Bot status\n` +
                `┃  ${config.prefix}owner - Owner info\n` +
                `┃\n╰━━━━━━━━━━━━━━━━━━╯\n` +
                `Owner-only control menu`
              );

              break;

            case 'ping':

              await reply('Pong! SACHI-M is responding.');

              break;

            case 'alive':

              await reply('SACHI-M bot is alive now ✅');

              break;

            case 'owner':

              await reply(
                `Owner: ${config.ownerNumber || 'Not configured'}`
              );

              break;

            default:

              await reply(
                `Unknown command. Type ${config.prefix}menu`
              );
          }

        } catch (error) {
          console.error('Message handler error:', error);
        }
      }
    });

  } catch (error) {

    starting = false;

    console.error('Bot startup failed:', error);

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;

        startBot().catch(err =>
          console.error('Restart error:', err)
        );

      }, 10000);
    }
  }
}

console.log(`Starting ${config.botName}...`);

startBot().catch(error =>
  console.error('Fatal startup error:', error)
);
