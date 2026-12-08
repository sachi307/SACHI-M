'use strict';

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');

// Keep the original SACHI-M features. Read settings from environment so the
// bot can still start even if the old config.js file is missing.
const ownerNumber = String(process.env.OWNER_NUMBER || process.env.ownerNumber || '')
  .replace(/\D/g, '');
const config = {
  ownerNumber,
  ownerJid: ownerNumber ? `${ownerNumber}@s.whatsapp.net` : '',
  prefix: process.env.PREFIX || process.env.prefix || '.',
  antidelete: true,
  antiedit: true,
  authDir: process.env.AUTH_DIR || './session',
};

// Original message cache used by reaction-save, VV/OTO/SV, antidelete and antiedit.
const msgCache = Object.create(null);
const MAX_CACHE = 1000;
let reconnectTimer = null;
let isStarting = false;

function digits(value) {
  return String(value || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function isOwner(sender) {
  return Boolean(config.ownerNumber && digits(sender) === config.ownerNumber);
}

function getMessageContent(message) {
  let content = message || {};
  for (let i = 0; i < 4; i++) {
    const next = content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.viewOnceMessageV2Extension?.message;
    if (!next) break;
    content = next;
  }
  return content;
}

function getText(message) {
  const content = getMessageContent(message);
  const key = Object.keys(content)[0];
  const body = key ? content[key] : {};
  return content.conversation ||
    content.extendedTextMessage?.text ||
    body?.caption || body?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption || '';
}

function getMediaType(message) {
  const content = getMessageContent(message);
  if (content.imageMessage) return 'image';
  if (content.videoMessage) return 'video';
  return null;
}

function rememberMessage(id, data) {
  if (!id) return;
  msgCache[id] = data;
  const keys = Object.keys(msgCache);
  if (keys.length > MAX_CACHE) {
    for (const oldKey of keys.slice(0, keys.length - MAX_CACHE)) delete msgCache[oldKey];
  }
}

async function sendSavedMedia(sock, jid, saved, caption) {
  if (!saved?.mediaBuffer) return false;
  if (saved.mediaType === 'video') {
    await sock.sendMessage(jid, { video: saved.mediaBuffer, caption });
  } else {
    await sock.sendMessage(jid, { image: saved.mediaBuffer, caption });
  }
  return true;
}

async function start() {
  if (isStarting) return;
  isStarting = true;

  try {
    fs.mkdirSync(config.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      auth: state,
      browser: ['SACHI-M', 'Chrome', '1.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    if (!state.creds.registered) {
      if (!config.ownerNumber) {
        console.log('ERROR: Set OWNER_NUMBER in Railway Variables (country code included, digits only).');
      } else {
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(config.ownerNumber);
            console.log('===========================');
            console.log('SACHI-M PAIR CODE:', code);
            console.log('WhatsApp > Linked Devices > Link with phone number');
            console.log('===========================');
          } catch (error) {
            console.log('Pair code error:', error?.message || error);
          }
        }, 3000);
      }
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
      if (connection === 'open') {
        isStarting = false;
        console.log('SACHI-M BOT CONNECTED ✅');
      }

      if (connection === 'close') {
        isStarting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          console.log('WhatsApp logged out. Remove the session folder and pair again.');
          return;
        }
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            start().catch(error => console.log('Reconnect error:', error));
          }, 5000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const m of messages) {
        try {
          if (!m.message || !m.key?.remoteJid || m.key.remoteJid === 'status@broadcast') continue;

          const from = m.key.remoteJid;
          const sender = m.key.participant || m.key.remoteJid;
          const ownerMessage = isOwner(sender);
          const msgId = m.key.id;
          const rawContent = m.message;
          const content = getMessageContent(rawContent);
          let text = getText(rawContent);

          // REACTION AUTO SAVE
          const reaction = content.reactionMessage || rawContent.reactionMessage;
          if (reaction && ownerMessage) {
            const target = msgCache[reaction.key?.id];
            if (target?.mediaBuffer && config.ownerJid) {
              await sendSavedMedia(sock, config.ownerJid, target,
                `❤️ REACT SAVE\nFrom: ${target.sender}\nTime: ${target.time}\nReact: ${reaction.text || '❤️'}`);
              await sock.sendMessage(from, { text: '✅ React ekata save kara owner inbox ekata!' }, { quoted: m });
            } else if (target && config.ownerJid) {
              await sock.sendMessage(config.ownerJid, { text: `❤️ REACT SAVE - Text:\n${target.text || '(no text)'}` });
            } else {
              await sock.sendMessage(from, { text: '❌ E msg eka bot cache eke naha. Bot online thiyeddi message eka receive wela thiyenna one.' }, { quoted: m });
            }
            continue;
          }

          // SAVE MESSAGES FOR ANTIDELETE / ANTIEDIT / VV
          const isViewOnce = Boolean(
            rawContent.viewOnceMessage || rawContent.viewOnceMessageV2 ||
            rawContent.viewOnceMessageV2Extension || content.viewOnceMessage ||
            content.viewOnceMessageV2 || content.viewOnceMessageV2Extension
          );
          const mediaType = getMediaType(rawContent);
          let mediaBuffer = null;

          if (mediaType || isViewOnce) {
            try {
              mediaBuffer = await downloadMediaMessage(m, 'buffer', {}, {
                logger: pino({ level: 'silent' }),
                reuploadRequest: sock.updateMediaMessage,
              });
            } catch (error) {
              console.log('Media cache error:', error?.message || error);
            }
          }

          if (text || isViewOnce || mediaType) {
            rememberMessage(msgId, {
              text,
              sender,
              from,
              mediaBuffer,
              mediaType: mediaType || (isViewOnce ? 'image' : null),
              isViewOnce,
              time: new Date().toLocaleString(),
            });
          }

          // OWNER-ONLY COMMANDS
          if (!ownerMessage || !text.startsWith(config.prefix)) continue;

          const commandText = text.slice(config.prefix.length).trim();
          if (!commandText) continue;
          const args = commandText.split(/\s+/);
          const cmd = args.shift().toLowerCase();
          const reply = (txt) => sock.sendMessage(from, { text: txt }, { quoted: m });

          // .vv / .oto / .sv
          if (cmd === 'vv' || cmd === 'oto' || cmd === 'sv') {
            const quotedId = m.message?.extendedTextMessage?.contextInfo?.stanzaId;
            const targetMsg = msgCache[quotedId];
            if (!targetMsg) {
              await reply('ViewOnce msg ekakata reply karala .vv gahanna. Kalin e msg eka bot ta receive wela thiyenna one. ❌');
              continue;
            }
            if (!config.ownerJid) {
              await reply('OWNER_NUMBER set karala naha. Railway Variables check karanna.');
              continue;
            }
            if (targetMsg.mediaBuffer) {
              await sendSavedMedia(sock, config.ownerJid, targetMsg,
                `✅ ViewOnce Saved\nFrom: ${targetMsg.sender}\nTime: ${targetMsg.time}`);
              await reply('✅ Owner inbox ekata save kara!');
            } else {
              await sock.sendMessage(config.ownerJid, { text: `✅ ViewOnce Text Saved:\n${targetMsg.text || '(no text)'}` });
              await reply('✅ Save kara!');
            }
            continue;
          }

          if (cmd === 'antidelete') {
            config.antidelete = args[0]?.toLowerCase() !== 'off';
            await reply(`Antidelete ${config.antidelete ? 'ON ✅' : 'OFF ❌'}`);
            continue;
          }

          if (cmd === 'antiedit') {
            config.antiedit = args[0]?.toLowerCase() !== 'off';
            await reply(`Antiedit ${config.antiedit ? 'ON ✅' : 'OFF ❌'}`);
            continue;
          }

          if (cmd === 'menu' || cmd === 'help') {
            await reply(
              `*PRIVATE BOT MENU*\n\n` +
              `❤️ Photo ekata react karama auto save wenawa\n` +
              `.vv - view once save karanna (reply karala)\n` +
              `.oto - view once owner ta yawanna\n` +
              `.sv - saved message owner ta yawanna\n` +
              `.antidelete on/off\n` +
              `.antiedit on/off\n` +
              `.menu`
            );
            continue;
          }
        } catch (error) {
          console.log('Message handler error:', error?.message || error);
        }
      }
    });

    // ANTIDELETE
    sock.ev.on('messages.delete', async (deleted) => {
      if (!config.antidelete || !config.ownerJid) return;
      const deletedKeys = Array.isArray(deleted) ? deleted : (deleted?.keys || []);
      for (const del of deletedKeys) {
        const old = msgCache[del.id];
        if (!old) continue;
        const txt = `🚨 *ANTIDELETE*\n\nDelete kare: @${digits(old.sender)}\nTime: ${old.time}\nMsg: ${old.text || '(media msg)'}`;
        await sock.sendMessage(config.ownerJid, { text: txt, mentions: [old.sender] });
        if (old.mediaBuffer) {
          await sendSavedMedia(sock, config.ownerJid, old, 'Delete karapu media eka 👆');
        }
      }
    });

    // ANTIEDIT
    sock.ev.on('messages.update', async (updates) => {
      if (!config.antiedit || !config.ownerJid) return;
      for (const update of updates) {
        const edited = update.update?.editedMessage ||
          update.update?.message?.protocolMessage?.editedMessage ||
          update.update?.message?.editedMessage;
        if (!edited) continue;
        const old = msgCache[update.key?.id];
        if (!old) continue;
        const newText = getText(edited) || '(media / empty message)';
        await sock.sendMessage(config.ownerJid, {
          text: `✏️ *ANTIEDIT*\n\nEdit kare: @${digits(old.sender)}\n\nKalin Msg: ${old.text || '(media msg)'}\nAluth Msg: ${newText}`,
          mentions: [old.sender],
        });
      }
    });

  } catch (error) {
    isStarting = false;
    console.log('Bot startup error:', error?.stack || error);
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        start().catch(err => console.log('Restart error:', err));
      }, 10000);
    }
  }
}

console.log('Starting SACHI-M...');
start().catch(error => console.log('Fatal error:', error));
