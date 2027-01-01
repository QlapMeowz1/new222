require('dotenv').config();
const {
    Client,
    Events,
    GatewayIntentBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    PermissionFlagsBits,
    ApplicationCommandOptionType,
    ApplicationCommandType,
    InteractionContextType,
    ApplicationIntegrationType,
    MessageFlags,
} = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    StreamType,
    VoiceConnectionStatus,
    entersState,
    NoSubscriberBehavior,
} = require('@discordjs/voice');
const play = require('play-dl');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { spawn } = require('child_process');
const { randomUUID } = require('node:crypto');
const scdl = require('soundcloud-downloader').default;

// ============ FFMPEG STATIC (CHO RENDER) ============
let resolvedFfmpegPath = 'ffmpeg';
try {
    const ffmpegPath = require('ffmpeg-static');
    if (ffmpegPath) {
        resolvedFfmpegPath = ffmpegPath;
        process.env.FFMPEG_PATH = ffmpegPath;
        const ffmpegDir = path.dirname(ffmpegPath);
        if (!process.env.PATH?.includes(ffmpegDir)) {
            process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`;
        }
        console.log('✅ Đã set FFMPEG_PATH:', ffmpegPath);
    }
} catch (e) {
    console.warn('⚠️ Không tìm thấy ffmpeg-static, sẽ dùng ffmpeg hệ thống nếu có.');
}
// ===================================================

const queues = new Map();
const history = new Map();

// ============ WEB SERVER (CHO RENDER + UPTIMEROBOT) ============
const app = express();

app.get('/', (req, res) => res.send('Bot is alive'));
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        discordReady: client.isReady(),
        uptime: Math.floor(process.uptime()),
        activeQueues: queues.size,
    });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => console.log(`🌐 Web server chạy ở port ${PORT}`));
// ============================================================

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const SOUNDCLOUD_CLIENT_ID = process.env.SOUNDCLOUD_CLIENT_ID;
const PREFIX = '!';
const DJ_ROLE_NAME = 'DJ';
const DATA_PATH = path.resolve('./data');
const VOICE_NOTIFY_CHANNEL_ID = process.env.VOICE_NOTIFY_CHANNEL_ID;
const MUTED_VOICE_CHANNEL_ID = '1515374689831223459';
const MIC_MUTE_EXEMPT_USER_ID = '929588158029504572';
const MIC_MUTE_LIMIT_MS = 15 * 60_000;
const MIC_MUTE_RETRY_MS = 60_000;
const VOLUME_STEP_PERCENT = 10;
const IDLE_DISCONNECT_MS = 60_000;
const MAX_CONSECUTIVE_ERRORS = 5;
const VOICE_COOLDOWN_MS = 5_000;
const HISTORY_LIMIT = 100;

if (!DISCORD_TOKEN) {
    console.error('❌ Thiếu DISCORD_TOKEN trong biến môi trường!');
    process.exit(1);
}

// Tạo thư mục data nếu chưa có
if (!fs.existsSync(DATA_PATH)) {
    fs.mkdirSync(DATA_PATH, { recursive: true });
}

// ============ SOUNDCLOUD CLIENT ID (CÓ LOCK CHỐNG RACE CONDITION) ============
let SC_CLIENT_ID = SOUNDCLOUD_CLIENT_ID || null;
let lastClientIdRefresh = 0;
let refreshPromise = null;
const CLIENT_ID_REFRESH_COOLDOWN_MS = 30_000;

async function refreshSoundCloudClientId(force = false) {
    const now = Date.now();
    if (!force && SC_CLIENT_ID && now - lastClientIdRefresh < CLIENT_ID_REFRESH_COOLDOWN_MS) {
        return SC_CLIENT_ID;
    }
    if (refreshPromise) return refreshPromise;

    refreshPromise = (async () => {
        try {
            const freeId = await play.getFreeClientID();
            if (freeId && freeId.length >= 20) {
                SC_CLIENT_ID = freeId;
                lastClientIdRefresh = Date.now();
                await play.setToken({ soundcloud: { client_id: freeId } });
                console.log('🔄 Đã làm mới SoundCloud client_id');
                return freeId;
            }
        } catch (e) {
            console.error('❌ Lỗi lấy SoundCloud client_id mới:', e.message);
        }

        if (SOUNDCLOUD_CLIENT_ID && SOUNDCLOUD_CLIENT_ID.length >= 20) {
            SC_CLIENT_ID = SOUNDCLOUD_CLIENT_ID;
            lastClientIdRefresh = Date.now();
            await play.setToken({ soundcloud: { client_id: SOUNDCLOUD_CLIENT_ID } });
            console.warn('⚠️ Dùng tạm SOUNDCLOUD_CLIENT_ID từ env.');
            return SC_CLIENT_ID;
        }
        return null;
    })();

    try {
        return await refreshPromise;
    } finally {
        refreshPromise = null;
    }
}

function isLikelyClientIdError(err) {
    const msg = (err?.message || '').toLowerCase();
    return (
        err?.statusCode === 401 ||
        err?.statusCode === 403 ||
        msg.includes('401') ||
        msg.includes('403') ||
        msg.includes('client_id') ||
        msg.includes('unauthorized') ||
        msg.includes('forbidden')
    );
}
// =========================================================================

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessageReactions,
    ],
});


// Audio Filters
const filters = {
    bassboost: 'bass=g=10',
    nightcore: 'atempo=1.3,asetrate=48000*1.25,aresample=48000',
    vaporwave: 'atempo=0.8',
    '8d': 'apulsator=hz=0.08',
    echo: 'aecho=0.8:0.9:1000:0.3',
    karaoke: 'stereotools=mlev=0.1',
    chipmunk: 'atempo=2,asetrate=48000*1.5,aresample=48000',
    slow: 'atempo=0.5',
    normal: '',
};

// ============ BOT READY ============
client.once(Events.ClientReady, () => {
    console.log(`✅ Bot đã sẵn sàng! Đã đăng nhập với tên: ${client.user.tag}`);
    console.log(`✅ Bot đang hoạt động trên ${client.guilds.cache.size} server(s)`);

    const destination = client.channels.cache.get(MUTED_VOICE_CHANNEL_ID);
    if (destination?.isVoiceBased()) {
        scanMutedVoiceStates(destination.guild);
    } else {
        console.warn(`⚠️ Không tìm thấy kênh thoại ${MUTED_VOICE_CHANNEL_ID}. Kiểm tra ID và quyền Xem kênh của bot.`);
    }

    registerMusicCommands().catch(error => console.error('❌ Lỗi đăng ký lệnh nhạc:', error.message));
});

const micMuteTimers = new Map();

function scanMutedVoiceStates(guild) {
    const destination = guild.channels.cache.get(MUTED_VOICE_CHANNEL_ID);
    if (!destination?.isVoiceBased()) return;

    const permissions = destination.permissionsFor(client.user);
    if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
        console.warn(`⚠️ Bot cần quyền Xem kênh và Kết nối tại kênh ${destination.id}.`);
    }
    console.log(`🎙️ Theo dõi tự tắt mic 15 phút tại server ${guild.id}, kênh đích ${destination.id}.`);
    for (const state of guild.voiceStates.cache.values()) updateMicMuteTimer(state);
}

client.on(Events.GuildAvailable, guild => {
    if (client.isReady()) scanMutedVoiceStates(guild);
});

function shouldTrackMicMute(state) {
    return state?.selfMute && state.channelId && state.channelId !== MUTED_VOICE_CHANNEL_ID &&
        state.id !== MIC_MUTE_EXEMPT_USER_ID && state.id !== client.user?.id && !state.member?.user.bot;
}

function updateMicMuteTimer(state) {
    const { guild, id } = state;
    const key = `${guild.id}:${id}`;
    const pending = micMuteTimers.get(key);
    if (!shouldTrackMicMute(state)) {
        clearTimeout(pending);
        micMuteTimers.delete(key);
        return;
    }
    if (pending || !guild.channels.cache.get(MUTED_VOICE_CHANNEL_ID)?.isVoiceBased()) return;

    scheduleMutedVoiceMove(guild, id, key, MIC_MUTE_LIMIT_MS);
}

function scheduleMutedVoiceMove(guild, id, key, delay) {
    const timer = setTimeout(async () => {
        if (micMuteTimers.get(key) !== timer) return;

        try {
            const snapshot = guild.voiceStates.cache.get(id);
            if (!shouldTrackMicMute(snapshot)) return;

            const member = snapshot.member ?? await guild.members.fetch(id);
            const current = guild.voiceStates.cache.get(id);
            if (micMuteTimers.get(key) !== timer || member.user.bot || !shouldTrackMicMute(current)) return;

            const destination = guild.channels.cache.get(MUTED_VOICE_CHANNEL_ID);
            if (!destination?.isVoiceBased()) {
                console.warn(`⚠️ Không tìm thấy kênh thoại đích ${MUTED_VOICE_CHANNEL_ID} tại server ${guild.id}.`);
                return;
            }
            const sourceChannelId = current.channelId;
            await current.setChannel(destination, 'Tắt mic liên tục trong 15 phút');
            console.log(`🎙️ Đã chuyển user ${id} từ kênh ${sourceChannelId} sang ${destination.id} do tắt mic quá 15 phút.`);
        } catch (error) {
            if (micMuteTimers.get(key) !== timer || !shouldTrackMicMute(guild.voiceStates.cache.get(id))) return;

            console.error(`❌ Không chuyển được user ${id} sang kênh ${MUTED_VOICE_CHANNEL_ID}:`, error.message);
            if (error.code === 50001 || error.code === 50013) {
                console.warn('⚠️ Kiểm tra quyền Di chuyển thành viên ở kênh nguồn và quyền Xem kênh, Kết nối ở kênh đích của bot.');
            }
            scheduleMutedVoiceMove(guild, id, key, MIC_MUTE_RETRY_MS);
        } finally {
            if (micMuteTimers.get(key) === timer) micMuteTimers.delete(key);
        }
    }, delay);

    micMuteTimers.set(key, timer);
    timer.unref();
}

// ============ NHẮC BẬT MIC KHI VÀO VOICE (CÓ DỌN COOLDOWN CHỐNG LEAK) ============
const voiceNotifyCooldown = new Map();

const cooldownCleanupInterval = setInterval(() => {
    const cutoff = Date.now() - VOICE_COOLDOWN_MS * 2;
    for (const [userId, ts] of voiceNotifyCooldown.entries()) {
        if (ts < cutoff) voiceNotifyCooldown.delete(userId);
    }
}, 10 * 60_000);
cooldownCleanupInterval.unref();

client.on('voiceStateUpdate', async (oldState, newState) => {
    try {
        // Xử lý khi bot bị kick/disconnect hoặc bị admin kéo sang kênh voice khác
        if (oldState.id === client.user?.id && oldState.channelId !== newState.channelId) {
            const guildId = oldState.guild.id;
            if (!newState.channelId) {
                if (queues.has(guildId)) {
                    console.log(`🔌 Bot đã bị ngắt kết nối khỏi voice ở guild ${guildId}, dọn queue.`);
                    cleanupQueue(guildId);
                }
                return;
            }
            const q = queues.get(guildId);
            if (q && newState.channel) {
                q.voiceChannel = newState.channel;
                console.log(`🔀 Bot được kéo sang kênh "${newState.channel.name}" ở guild ${guildId}`);
            }
            return;
        }

        updateMicMuteTimer(newState);

        const member = newState.member;
        if (!member || member.user.bot || member.id === MIC_MUTE_EXEMPT_USER_ID) return;

        const changedChannel = oldState.channelId !== newState.channelId;
        const joinedOrMoved = changedChannel && newState.channelId !== null;
        if (!joinedOrMoved || !newState.selfMute) return;

        if (!VOICE_NOTIFY_CHANNEL_ID) return;

        const now = Date.now();
        const lastNotify = voiceNotifyCooldown.get(member.id) || 0;
        if (now - lastNotify < VOICE_COOLDOWN_MS) return;
        voiceNotifyCooldown.set(member.id, now);

        const notifyChannel = newState.guild.channels.cache.get(VOICE_NOTIFY_CHANNEL_ID);
        if (!notifyChannel || !notifyChannel.isTextBased()) return;

        await notifyChannel.send({
            content: `thằng cu ${member} vào kênh **${newState.channel.name}** mà đéo bật mic, bị câm à`,
        });

        console.log(`📢 Đã nhắc ${member.user.tag} bật mic tại kênh "${newState.channel.name}"`);
    } catch (error) {
        console.error('❌ Lỗi voiceStateUpdate:', error.message);
    }
});

// ============ XỬ LÝ INTERACTION ĐIỀU KHIỂN ============
const musicCommands = [
    ['play', 'Phát nhạc từ tên bài hoặc link SoundCloud', { name: 'bai', description: 'Tên bài hát hoặc link SoundCloud', type: ApplicationCommandOptionType.String, required: true }],
    ['search', 'Tìm bài hát trên SoundCloud', { name: 'tu-khoa', description: 'Tên bài hát hoặc nghệ sĩ', type: ApplicationCommandOptionType.String, required: true }],
    ['queue', 'Xem hàng đợi'],
    ['nowplaying', 'Xem bài đang phát'],
    ['pause', 'Tạm dừng nhạc'],
    ['resume', 'Tiếp tục phát nhạc'],
    ['skip', 'Chuyển sang bài tiếp theo'],
    ['remove', 'Xóa một bài sắp phát', { name: 'vi-tri', description: 'Vị trí trong hàng đợi, tính từ 1', type: ApplicationCommandOptionType.Integer, minValue: 1, required: true }],
    ['shuffle', 'Trộn các bài sắp phát'],
    ['loop', 'Bật hoặc tắt lặp bài'],
    ['volume', 'Chỉnh âm lượng', { name: 'muc', description: 'Âm lượng từ 0 đến 200 phần trăm', type: ApplicationCommandOptionType.Integer, minValue: 0, maxValue: 200, required: true }],
    ['stop', 'Dừng nhạc và rời kênh thoại'],
    ['filter', 'Chọn hiệu ứng âm thanh', {
        name: 'hieu-ung', description: 'Chọn normal để tắt hiệu ứng', type: ApplicationCommandOptionType.String,
        choices: Object.keys(filters).map(name => ({ name, value: name })),
    }],
    ['save', 'Lưu hàng đợi', { name: 'ten', description: 'Tên để lưu hàng đợi', type: ApplicationCommandOptionType.String, required: true }],
    ['load', 'Tải hàng đợi đã lưu', { name: 'ten', description: 'Tên hàng đợi đã lưu', type: ApplicationCommandOptionType.String, required: true }],
    ['saved', 'Xem các hàng đợi đã lưu'],
    ['history', 'Xem lịch sử phát nhạc'],
    ['autoplay', 'Bật hoặc tắt tự động phát'],
    ['panel', 'Mở bảng điều khiển nhạc'],
    ['stats', 'Xem trạng thái trình phát'],
    ['help', 'Xem hướng dẫn lệnh nhạc'],
].map(([name, description, option]) => ({
    name,
    description,
    type: ApplicationCommandType.ChatInput,
    contexts: [InteractionContextType.Guild],
    integrationTypes: [ApplicationIntegrationType.GuildInstall],
    options: option ? [option] : [],
}));
const musicCommandNames = new Set(musicCommands.map(command => command.name));

async function registerMusicCommands() {
    const manager = client.application.commands;
    const existing = await manager.fetch();

    for (const command of musicCommands) {
        const current = existing.find(entry => entry.type === command.type && entry.name === command.name);
        if (!current?.equals(command, true)) await manager.create(command);
    }
    console.log(`✅ Đã đồng bộ ${musicCommands.length} lệnh nhạc /`);
}

async function handleMusicSlashCommand(interaction) {
    const { commandName, guild, channel, member, user, client } = interaction;
    if (!interaction.inCachedGuild() || !musicCommandNames.has(commandName)) return;

    const args = interaction.options.data.map(option => String(option.value));
    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const reply = async payload => {
            const options = typeof payload === 'string' ? { content: payload } : payload;
            const firstReply = !interaction.replied;
            const response = firstReply
                ? await interaction.editReply(options)
                : await interaction.followUp({ ...options, flags: MessageFlags.Ephemeral });
            return {
                edit: update => firstReply ? interaction.editReply(update) : interaction.webhook.editMessage(response.id, update),
                awaitMessageComponent: options => response.awaitMessageComponent(options),
            };
        };
        await runMusicCommand({
            guild, channel, member, client, author: user,
            reply, privateReply: reply,
        }, commandName, args);
    } catch (error) {
        console.error(`❌ Lỗi lệnh /${commandName}:`, error);
        if (interaction.deferred && !interaction.replied) {
            await interaction.editReply('❌ Không thể xử lý lệnh nhạc.').catch(() => {});
        }
    }
}

client.on('interactionCreate', async (interaction) => {
    if (interaction.isChatInputCommand()) return handleMusicSlashCommand(interaction);
    if (!interaction.isButton()) return;

    const [scope, guildId, sessionId, action] = interaction.customId.split(':');
    const controlButtons = new Set([
        'pause_btn',
        'resume_btn',
        'skip_btn',
        'stop_btn',
        'loop_btn',
        'shuffle_btn',
        'queue_btn',
        'np_btn',
        'volume_down_btn',
        'volume_up_btn',
    ]);
    if (scope !== 'music') {
        if (controlButtons.has(interaction.customId)) {
            await interaction.reply({ content: 'Bảng công khai đã hết hiệu lực. Dùng `/panel` để mở bảng riêng.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return;
    }
    if (!controlButtons.has(action) || (interaction.guildId && interaction.guildId !== guildId)) return;

    try {
        const serverQueue = queues.get(guildId);
        if (!serverQueue || serverQueue.panelSessionId !== sessionId) {
            return await interaction.reply({ content: '❌ Bảng điều khiển này đã hết hiệu lực.', ephemeral: true });
        }
        if (serverQueue.ownerId !== interaction.user.id) {
            return await interaction.reply({ content: '❌ Chỉ người bắt đầu phiên phát mới có thể dùng bảng này.', ephemeral: true });
        }

        const member = client.guilds.cache.get(guildId)?.members.cache.get(interaction.user.id);
        if (!hasDJMemberPermission(member)) {
            return await interaction.reply({ content: '❌ Bạn cần role DJ hoặc quyền Quản lý kênh!', ephemeral: true });
        }

        switch (action) {
            case 'pause_btn':
                if (!serverQueue.player) {
                    return await interaction.reply({ content: '❌ Không có bài nào đang phát!', ephemeral: true });
                }
                if (serverQueue.player.state.status === AudioPlayerStatus.Paused) {
                    return await interaction.reply({ content: '⏸️ Đã tạm dừng rồi!', ephemeral: true });
                }
                serverQueue.player.pause();
                await interaction.reply({ content: '⏸️ Đã tạm dừng!', ephemeral: true });
                break;

            case 'resume_btn':
                if (!serverQueue.player) {
                    return await interaction.reply({ content: '❌ Không có bài nào đang phát!', ephemeral: true });
                }
                if (serverQueue.player.state.status !== AudioPlayerStatus.Paused) {
                    return await interaction.reply({ content: '▶️ Nhạc đang phát rồi!', ephemeral: true });
                }
                serverQueue.player.unpause();
                await interaction.reply({ content: '▶️ Đã tiếp tục!', ephemeral: true });
                break;

            case 'skip_btn':
                if (!serverQueue.player || serverQueue.songs.length === 0) {
                    return await interaction.reply({ content: '❌ Không có bài nào để skip!', ephemeral: true });
                }
                serverQueue.skipOnce = true;
                serverQueue.player.stop(true);
                await interaction.reply({ content: '⏭️ Đã skip!', ephemeral: true });
                break;

            case 'stop_btn':
                cleanupQueue(guildId);
                await interaction.reply({ content: '⏹️ Đã dừng!', ephemeral: true });
                break;

            case 'volume_down_btn':
            case 'volume_up_btn': {
                if (!serverQueue.player) {
                    return await interaction.reply({ content: '❌ Không có bài nào đang phát!', ephemeral: true });
                }
                const currentPercent = Math.round((serverQueue.volume ?? 0.5) * 100);
                const change = action === 'volume_up_btn' ? VOLUME_STEP_PERCENT : -VOLUME_STEP_PERCENT;
                const percent = Math.max(0, Math.min(200, currentPercent + change));
                setQueueVolume(serverQueue, percent);
                await interaction.reply({ content: `🔊 Âm lượng hiện tại **${percent}%**`, ephemeral: true });
                break;
            }

            case 'loop_btn':
                serverQueue.loop = !serverQueue.loop;
                await interaction.reply({ content: `🔁 Loop: ${serverQueue.loop ? 'BẬT' : 'TẮT'}`, ephemeral: true });
                break;

            case 'shuffle_btn':
                if (serverQueue.songs.length < 3) {
                    return await interaction.reply({ content: '❌ Cần ít nhất 3 bài (gồm bài đang phát) để trộn!', ephemeral: true });
                }
                shuffleUpcomingSongs(serverQueue);
                await interaction.reply({ content: '🔀 Đã trộn danh sách!', ephemeral: true });
                break;

            case 'queue_btn':
                await interaction.reply({ embeds: [createQueueEmbed(serverQueue)], ephemeral: true });
                break;

            case 'np_btn':
                if (serverQueue.songs.length === 0) {
                    return await interaction.reply({ content: '❌ Không có bài nào đang phát!', ephemeral: true });
                }
                await interaction.reply({ embeds: [createNPEmbed(serverQueue)], ephemeral: true });
                break;
        }
    } catch (error) {
        console.error('❌ Lỗi interactionCreate:', error.message);
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: '❌ Có lỗi xảy ra khi xử lý nút bấm!', ephemeral: true }).catch(() => {});
        }
    }
});

// ============ XỬ LÝ TIN NHẮN ============
const DJ_COMMANDS = new Set([
    'play', 'p',
    'skip', 's',
    'stop',
    'pause',
    'resume',
    'volume', 'vol',
    'shuffle',
    'remove',
    'loop',
    'filter',
    'autoplay',
    'load',
]);

client.on('messageCreate', async (message) => {
    if (message.author.bot || !message.guild || !message.member) return;
    if (!message.content.startsWith(PREFIX)) return;

    const args = message.content.slice(PREFIX.length).trim().split(/ +/);
    const command = args.shift()?.toLowerCase() || 'panel';
    await runMusicCommand(message, command, args);
});

async function runMusicCommand(message, command, args) {
    if (DJ_COMMANDS.has(command) && !hasDJPermission(message)) {
        return message.reply('❌ Bạn cần role **DJ** hoặc quyền **Quản lý kênh** để dùng lệnh này!').catch(() => {});
    }

    try {
        switch (command) {
            case 'play':
            case 'p': {
                const query = args.join(' ');
                if (!query) return message.reply('❌ Vui lòng nhập tên bài hát hoặc link SoundCloud!');
                await playHandler(message, query);
                break;
            }
            case 'search': {
                const query = args.join(' ');
                if (!query) return message.reply('❌ Vui lòng nhập từ khóa tìm kiếm!');
                await searchHandler(message, query);
                break;
            }
            case 'queue':
            case 'q':
                await queueHandler(message);
                break;
            case 'np':
            case 'nowplaying':
                await npHandler(message);
                break;
            case 'pause':
                await pauseHandler(message);
                break;
            case 'resume':
                await resumeHandler(message);
                break;
            case 'skip':
            case 's':
                await skipHandler(message);
                break;
            case 'remove':
                await removeHandler(message, args[0]);
                break;
            case 'shuffle':
                await shuffleHandler(message);
                break;
            case 'loop':
                await loopHandler(message);
                break;
            case 'volume':
            case 'vol':
                await volumeHandler(message, args[0]);
                break;
            case 'stop':
                await stopHandler(message);
                break;
            case 'filter':
                await filterHandler(message, args);
                break;
            case 'save':
                await saveQueueHandler(message, args[0]);
                break;
            case 'load':
                await loadQueueHandler(message, args[0]);
                break;
            case 'saved':
                await listSavedHandler(message);
                break;
            case 'history':
                await historyHandler(message);
                break;
            case 'autoplay':
                await autoplayHandler(message);
                break;
            case 'panel':
            case 'menu':
                await panelHandler(message);
                break;
            case 'stats':
                await statsHandler(message);
                break;
            case 'help':
                await helpHandler(message);
                break;
        }
    } catch (error) {
        console.error(`❌ Lỗi lệnh nhạc ${command}:`, error);
        await message.reply(`❌ Có lỗi xảy ra: ${error.message}`).catch(() => {});
    }
}

// ============ CÁC HÀM HANDLER ============

async function ensureSoundCloudReady() {
    if (!SC_CLIENT_ID) {
        await refreshSoundCloudClientId(true);
    }
}

async function ensureVoicePermissions(message) {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) {
        await message.reply('❌ Bạn phải ở trong kênh thoại!');
        return null;
    }

    const permissions = voiceChannel.permissionsFor(message.client.user);
    if (
        !permissions?.has(PermissionFlagsBits.Connect) ||
        !permissions?.has(PermissionFlagsBits.Speak)
    ) {
        await message.reply('❌ Bot cần quyền **Kết nối** và **Nói** trong kênh thoại!');
        return null;
    }

    return voiceChannel;
}

async function sendPrivateMusicReply(message, payload) {
    if (message.privateReply) return message.privateReply(payload);

    try {
        return await message.author.send(payload);
    } catch {
        await message.reply('Không gửi được tin nhắn riêng. Hãy dùng lệnh `/play`, `/search` hoặc `/panel` trong kênh này.').catch(() => {});
        return null;
    }
}

function openPrivatePlaybackPanel(serverQueue, message, openPanel) {
    if (!serverQueue.ownerId) {
        serverQueue.ownerId = message.author.id;
        serverQueue.panelSessionId = randomUUID();
    }
    if (serverQueue.ownerId !== message.author.id || serverQueue.playbackPanel) return false;

    serverQueue.playbackPanel = openPanel().catch(() => null);
    return true;
}

async function startOrAppendTrack(message, voiceChannel, songInfo, openPanel) {
    const serverQueue = getOrCreateQueue(message, voiceChannel);
    clearIdleTimer(serverQueue);
    serverQueue.textChannel = message.channel;
    serverQueue.voiceChannel = voiceChannel;
    serverQueue.songs.push(songInfo);

    const position = serverQueue.songs.length;
    const usesPanel = position === 1 && openPrivatePlaybackPanel(serverQueue, message, openPanel);
    if (!serverQueue.connection || serverQueue.connection.state.status === VoiceConnectionStatus.Destroyed) {
        await joinAndPlay(message, voiceChannel);
    } else if (!serverQueue.isPlaying && !serverQueue.isLoading && serverQueue.songs.length === 1) {
        playSong(message.guild.id);
    }
    return { position, usesPanel };
}

async function playHandler(message, query) {
    const soundCloudPath = isSoundCloudWebUrl(query) ? new URL(query).pathname : null;
    if (soundCloudPath === '/discover' || soundCloudPath?.startsWith('/discover/')) {
        return message.reply('❌ Bot chưa hỗ trợ link SoundCloud Discover cá nhân hóa. Hãy gửi link chia sẻ của từng bài hoặc thêm các bài vào một playlist công khai rồi gửi link playlist đó.');
    }

    const voiceChannel = await ensureVoicePermissions(message);
    if (!voiceChannel) return;

    await ensureSoundCloudReady();

    let loadingMsg;
    try {
        // Playlist
        if (/^\/[^/]+\/sets\/[^/]+/.test(soundCloudPath ?? '')) {
            loadingMsg = await message.reply('🔄 Đang tải playlist...');
            const playlist = await play.soundcloud(query);
            const tracks = await playlist.all_tracks();

            if (!tracks || tracks.length === 0) {
                return loadingMsg.edit('❌ Playlist trống hoặc không thể tải!');
            }

            const serverQueue = getOrCreateQueue(message, voiceChannel);
            clearIdleTimer(serverQueue);
            serverQueue.textChannel = message.channel;
            serverQueue.voiceChannel = voiceChannel;
            tracks.forEach((track) => serverQueue.songs.push(track));

            const embed = new EmbedBuilder()
                .setColor('#00FF00')
                .setTitle('📋 Playlist đã thêm')
                .setDescription(`**${(playlist.name || 'SoundCloud Playlist').slice(0, 200)}**`)
                .addFields(
                    { name: '📊 Số bài', value: `${tracks.length}`, inline: true },
                    { name: '📌 Vị trí cuối', value: `#${serverQueue.songs.length}`, inline: true }
                );

            await loadingMsg.edit({ content: null, embeds: [embed] });
            openPrivatePlaybackPanel(serverQueue, message, () => message.privateReply
                ? Promise.resolve(loadingMsg)
                : sendPrivateMusicReply(message, { content: '🔄 Đang tải nhạc...' }));
            loadingMsg = null;

            if (!serverQueue.connection || serverQueue.connection.state.status === VoiceConnectionStatus.Destroyed) {
                await joinAndPlay(message, voiceChannel);
            } else if (!serverQueue.isPlaying && !serverQueue.isLoading) {
                playSong(message.guild.id);
            }
            return;
        }

        // Link SoundCloud trực tiếp
        if (soundCloudPath) {
            const songInfo = await play.soundcloud(query);
            if (!songInfo) {
                return message.reply('❌ Không lấy được thông tin bài hát từ link này!');
            }

            const { position, usesPanel } = await startOrAppendTrack(message, voiceChannel, songInfo, () =>
                sendPrivateMusicReply(message, { content: '🔄 Đang tải nhạc...' })
            );
            if (usesPanel) return;

            const embed = new EmbedBuilder()
                .setColor('#00FF00')
                .setTitle('✅ Đã thêm vào hàng đợi')
                .setDescription(`[${songInfo.name}](${songInfo.permalink || songInfo.url})`)
                .addFields(
                    { name: '👤 Nghệ sĩ', value: songInfo.user?.name || 'Unknown', inline: true },
                    { name: '⏱️ Thời lượng', value: songInfo.durationRaw || 'N/A', inline: true },
                    { name: '📊 Vị trí', value: `#${position}`, inline: true }
                )
                .setThumbnail(songInfo.thumbnail?.url || null);

            await message.reply({ embeds: [embed] });
            return;
        }

        // Tìm kiếm -> Menu chọn
        await runSearchSelection(message, query, 'select_song', 'play');
    } catch (error) {
        console.error('Lỗi playHandler:', error);
        const notFound = error.statusCode === 404 || error.message === 'Got 404 from the request';
        const errorText = notFound
            ? '❌ Không tìm thấy bài hát hoặc playlist trên SoundCloud. Hãy kiểm tra lại link chia sẻ và quyền truy cập.'
            : '❌ Lỗi: ' + error.message;
        if (loadingMsg) {
            await loadingMsg.edit(errorText).catch(() => {});
        } else {
            await message.reply(errorText).catch(() => {});
        }
    }
}

async function searchHandler(message, query) {
    await ensureSoundCloudReady();
    try {
        await runSearchSelection(message, query, 'search_select', 'search');
    } catch (error) {
        console.error('Lỗi searchHandler:', error);
        await message.reply('❌ Lỗi tìm kiếm: ' + error.message).catch(() => {});
    }
}

async function runSearchSelection(message, query, idPrefix, cmdName) {
    const searchResults = await play.search(query, {
        source: { soundcloud: 'tracks' },
        limit: 10,
    });

    if (!searchResults || searchResults.length === 0) {
        return message.reply('❌ Không tìm thấy bài hát nào!');
    }

    const customId = `${idPrefix}_${message.author.id}_${Date.now()}`;
    const selectMenu = new StringSelectMenuBuilder()
        .setCustomId(customId)
        .setPlaceholder('🎵 Chọn bài hát muốn phát...')
        .addOptions(
            searchResults.map((track, index) => ({
                label: (track.name || 'Unknown').slice(0, 100),
                description: `👤 ${track.user?.name || 'Unknown'} | ⏱️ ${track.durationRaw || 'N/A'}`.slice(0, 100),
                value: `track_${index}`,
                emoji: index === 0 ? '🎵' : '🎶',
            }))
        );

    const row = new ActionRowBuilder().addComponents(selectMenu);

    const embed = new EmbedBuilder()
        .setColor('#FF7700')
        .setTitle(`🔍 Kết quả tìm kiếm cho: "${query.slice(0, 180)}"`)
        .setDescription('👇 **Chọn bài hát từ menu bên dưới** (Hết hạn sau 60 giây)')
        .addFields(
            searchResults.map((track, index) => ({
                name: `${index + 1}. ${(track.name || 'Unknown').slice(0, 240)}`,
                value: `👤 ${track.user?.name || 'Unknown'} | ⏱️ ${track.durationRaw || 'N/A'}${cmdName === 'search' ? ` | [Link](${track.permalink || track.url})` : ''}`.slice(0, 1000),
                inline: false,
            }))
        )
        .setFooter({ text: `Tìm thấy ${searchResults.length} kết quả | Menu sẽ tự hủy sau 60s` });

    const response = await sendPrivateMusicReply(message, { embeds: [embed], components: [row] });
    if (!response) return;

    const filter = (i) => i.customId === customId && i.user.id === message.author.id;

    const interaction = await response.awaitMessageComponent({ filter, time: 60_000 }).catch(() => null);
    if (!interaction) {
        const timeoutEmbed = new EmbedBuilder()
            .setColor('#FF0000')
            .setTitle('⏰ Hết thời gian chọn')
            .setDescription('Bạn đã không chọn bài hát trong 60 giây!')
            .setFooter({ text: `Dùng /${cmdName} hoặc !${cmdName} để tìm kiếm lại` });

        await response.edit({ embeds: [timeoutEmbed], components: [] }).catch(() => {});
        return;
    }

    try {
        const selectedIndex = parseInt(interaction.values[0].replace('track_', ''), 10);
        const songInfo = searchResults[selectedIndex];

        if (!songInfo) {
            return interaction.update({
                content: '❌ Lựa chọn không hợp lệ!',
                embeds: [],
                components: [],
            });
        }

        const voiceChannel = message.member?.voice?.channel;
        if (!voiceChannel) {
            return interaction.update({
                content: '❌ Bạn phải vào kênh thoại trước!',
                embeds: [],
                components: [],
            });
        }

        const permissions = voiceChannel.permissionsFor(message.client.user);
        if (
            !permissions?.has(PermissionFlagsBits.Connect) ||
            !permissions?.has(PermissionFlagsBits.Speak)
        ) {
            return interaction.update({
                content: '❌ Bot cần quyền **Kết nối** và **Nói** trong kênh thoại!',
                embeds: [],
                components: [],
            });
        }

        await interaction.deferUpdate();
        const { position, usesPanel } = await startOrAppendTrack(message, voiceChannel, songInfo, () =>
            response.edit({ content: '🔄 Đang tải nhạc...', embeds: [], components: [] }).then(() => response)
        );
        if (usesPanel) return;

        const updatedEmbed = new EmbedBuilder()
            .setColor('#00FF00')
            .setTitle('✅ Đã thêm vào hàng đợi')
            .setDescription(`[${songInfo.name}](${songInfo.permalink || songInfo.url})`)
            .addFields(
                { name: '👤 Nghệ sĩ', value: songInfo.user?.name || 'Unknown', inline: true },
                { name: '⏱️ Thời lượng', value: songInfo.durationRaw || 'N/A', inline: true },
                { name: '📊 Vị trí', value: `#${position}`, inline: true },
                { name: '👤 Người chọn', value: interaction.user.tag, inline: true }
            )
            .setThumbnail(songInfo.thumbnail?.url || null);

        await response.edit({ embeds: [updatedEmbed], components: [] });
    } catch (error) {
        console.error('❌ Lỗi chọn bài hát:', error.message);
        await response.edit({ content: '❌ Không thể thêm bài đã chọn.', embeds: [], components: [] }).catch(() => {});
    }
}

async function queueHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue || serverQueue.songs.length === 0) {
        return message.reply('📭 Hàng đợi trống!');
    }
    await message.reply({ embeds: [createQueueEmbed(serverQueue)] });
}

async function npHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue || serverQueue.songs.length === 0) {
        return message.reply('❌ Không có bài nào đang phát!');
    }
    await message.reply({ embeds: [createNPEmbed(serverQueue)] });
}

async function pauseHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue?.player) return message.reply('❌ Không có bài nào đang phát!');
    if (serverQueue.player.state.status === AudioPlayerStatus.Paused) {
        return message.reply('⏸️ Đã tạm dừng rồi!');
    }
    serverQueue.player.pause();
    await message.reply('⏸️ Đã tạm dừng!');
}

async function resumeHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue?.player) return message.reply('❌ Không có bài nào đang phát!');
    if (serverQueue.player.state.status !== AudioPlayerStatus.Paused) {
        return message.reply('▶️ Nhạc đang phát rồi!');
    }
    serverQueue.player.unpause();
    await message.reply('▶️ Đã tiếp tục!');
}

async function skipHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue?.player || serverQueue.songs.length === 0) {
        return message.reply('❌ Không có bài nào đang phát!');
    }

    const skipped = serverQueue.songs[0];
    serverQueue.skipOnce = true;
    serverQueue.player.stop(true);

    const embed = new EmbedBuilder()
        .setColor('#FFA500')
        .setTitle('⏭️ Đã skip')
        .setDescription(`[${skipped.name}](${skipped.permalink || skipped.url})`);

    await message.reply({ embeds: [embed] });
}

async function removeHandler(message, indexStr) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue || serverQueue.songs.length < 2) {
        return message.reply('❌ Không có bài nào trong hàng đợi để xóa!');
    }

    const index = parseInt(indexStr, 10);
    if (isNaN(index) || index < 1 || index >= serverQueue.songs.length) {
        return message.reply(`❌ Nhập số từ 1 đến ${serverQueue.songs.length - 1}!`);
    }

    const removed = serverQueue.songs.splice(index, 1)[0];
    await message.reply(`🗑️ Đã xóa: **${removed.name}**`);
}

async function shuffleHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue || serverQueue.songs.length < 3) {
        return message.reply('❌ Cần ít nhất 3 bài (gồm bài đang phát) để trộn!');
    }

    shuffleUpcomingSongs(serverQueue);
    await message.reply('🔀 Đã trộn danh sách!');
}

async function loopHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue) return message.reply('❌ Không có bài nào đang phát!');

    serverQueue.loop = !serverQueue.loop;

    const embed = new EmbedBuilder()
        .setColor(serverQueue.loop ? '#00FF00' : '#FF0000')
        .setTitle(serverQueue.loop ? '🔁 Loop: BẬT' : '🔁 Loop: TẮT')
        .setDescription(serverQueue.loop ? 'Bài hát sẽ lặp lại' : 'Phát bình thường');

    await message.reply({ embeds: [embed] });
}

function setQueueVolume(serverQueue, percent) {
    serverQueue.volume = percent / 100;
    serverQueue.resource?.volume?.setVolume(serverQueue.volume);
}

async function volumeHandler(message, volStr) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue?.player) return message.reply('❌ Không có bài nào đang phát!');

    const volume = parseInt(volStr, 10);
    if (isNaN(volume) || volume < 0 || volume > 200) {
        return message.reply('❌ Vui lòng nhập âm lượng từ 0-200!');
    }

    setQueueVolume(serverQueue, volume);

    const filled = Math.floor(volume / 10);
    const embed = new EmbedBuilder()
        .setColor('#0099FF')
        .setTitle('🔊 Âm lượng')
        .setDescription(`${'█'.repeat(filled)}${'░'.repeat(20 - filled)}`)
        .addFields({ name: 'Giá trị', value: `${volume}%`, inline: true });

    await message.reply({ embeds: [embed] });
}

async function stopHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue) return message.reply('❌ Bot không ở trong kênh!');

    cleanupQueue(message.guild.id);
    await message.reply('⏹️ Đã dừng và rời kênh!');
}

async function filterHandler(message, args) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue?.player) return message.reply('❌ Không có bài nào đang phát!');

    if (!args.length) {
        const filterList = Object.keys(filters).join(', ');
        return message.reply(`🎛️ Filters có sẵn: \`${filterList}\`\nDùng: \`!filter <tên>\` hoặc \`!filter normal\` để tắt`);
    }

    const filterName = args[0].toLowerCase();
    if (!(filterName in filters)) {
        return message.reply('❌ Filter không tồn tại! Dùng `!filter` để xem danh sách');
    }

    serverQueue.filter = filterName;

    const embed = new EmbedBuilder()
        .setColor('#FF00FF')
        .setTitle('🎨 Audio Filter')
        .setDescription(`Filter: **${filterName}**`)
        .addFields({ name: 'FFmpeg', value: `\`${filters[filterName] || 'none (normal)'}\`` });

    await message.reply({ embeds: [embed] });

    // Đánh dấu replay bài hiện tại với filter mới (không shift queue)
    if (serverQueue.songs.length > 0 && serverQueue.player.state.status !== AudioPlayerStatus.Idle) {
        serverQueue.replayCurrent = true;
        serverQueue.player.stop(true);
    }
}

function sanitizeQueueName(name) {
    if (!name || typeof name !== 'string') return null;
    const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    return cleaned.length > 0 ? cleaned : null;
}

async function saveQueueHandler(message, rawName) {
    const name = sanitizeQueueName(rawName);
    if (!name) return message.reply('❌ Vui lòng đặt tên hợp lệ (chỉ gồm chữ, số, `_`, `-`): `!save <tên>`');

    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue || serverQueue.songs.length === 0) {
        return message.reply('❌ Không có gì để lưu!');
    }

    const saveData = {
        name,
        songs: serverQueue.songs.map((s) => ({
            name: s.name,
            url: s.permalink || s.url,
            user: s.user?.name,
            duration: s.durationRaw,
        })),
        filter: serverQueue.filter,
        volume: serverQueue.volume,
        loop: serverQueue.loop,
        savedBy: message.author.tag,
        savedAt: new Date().toISOString(),
    };

    const filePath = path.join(DATA_PATH, `queue_${message.guild.id}_${name}.json`);
    await fs.promises.writeFile(filePath, JSON.stringify(saveData, null, 2), 'utf8');

    const embed = new EmbedBuilder()
        .setColor('#00FF00')
        .setTitle('💾 Đã lưu danh sách phát')
        .addFields(
            { name: '📝 Tên', value: name, inline: true },
            { name: '📊 Số bài', value: `${serverQueue.songs.length}`, inline: true },
            { name: '👤 Người lưu', value: message.author.tag, inline: true }
        );

    await message.reply({ embeds: [embed] });
}

async function loadQueueHandler(message, rawName) {
    const name = sanitizeQueueName(rawName);
    if (!name) return message.reply('❌ Vui lòng nhập tên hợp lệ: `!load <tên>`');

    const filePath = path.join(DATA_PATH, `queue_${message.guild.id}_${name}.json`);
    if (!fs.existsSync(filePath)) {
        return message.reply('❌ Không tìm thấy danh sách đã lưu! Dùng `!saved` để xem danh sách');
    }

    const voiceChannel = await ensureVoicePermissions(message);
    if (!voiceChannel) return;

    await ensureSoundCloudReady();

    let saveData;
    try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        saveData = JSON.parse(raw);
    } catch {
        return message.reply('❌ File lưu bị lỗi hoặc không đọc được!');
    }

    const loadingMsg = await message.reply(`🔄 Đang tải playlist **${name}**...`);
    const serverQueue = getOrCreateQueue(message, voiceChannel);
    clearIdleTimer(serverQueue);
    serverQueue.textChannel = message.channel;
    serverQueue.voiceChannel = voiceChannel;

    let loadedCount = 0;
    for (const savedSong of saveData.songs || []) {
        try {
            if (!savedSong?.url) continue;
            const songInfo = await play.soundcloud(savedSong.url);
            if (songInfo) {
                serverQueue.songs.push(songInfo);
                loadedCount++;
            }
        } catch (e) {
            console.warn(`⚠️ Không thể tải lại: ${savedSong?.name} (${e.message})`);
        }
    }

    serverQueue.filter = saveData.filter && saveData.filter in filters ? saveData.filter : 'normal';
    serverQueue.volume = typeof saveData.volume === 'number'
        ? Math.min(2, Math.max(0, saveData.volume))
        : 0.5;
    serverQueue.loop = Boolean(saveData.loop);

    const embed = new EmbedBuilder()
        .setColor('#00FF00')
        .setTitle('📂 Đã tải danh sách phát')
        .addFields(
            { name: '📝 Tên', value: name, inline: true },
            { name: '📊 Tải thành công', value: `${loadedCount}/${(saveData.songs || []).length}`, inline: true },
            { name: '🎨 Filter', value: serverQueue.filter, inline: true }
        );

    await loadingMsg.edit({ content: null, embeds: [embed] });

    if (serverQueue.songs.length > 0) {
        openPrivatePlaybackPanel(serverQueue, message, () => message.privateReply
            ? Promise.resolve(loadingMsg)
            : sendPrivateMusicReply(message, { content: '🔄 Đang tải nhạc...' }));
        if (!serverQueue.connection || serverQueue.connection.state.status === VoiceConnectionStatus.Destroyed) {
            await joinAndPlay(message, voiceChannel);
        } else if (!serverQueue.isPlaying && !serverQueue.isLoading) {
            playSong(message.guild.id);
        }
    }
}

async function listSavedHandler(message) {
    const prefix = `queue_${message.guild.id}_`;
    const files = (await fs.promises.readdir(DATA_PATH))
        .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
        .map((f) => f.slice(prefix.length, -5));

    if (files.length === 0) {
        return message.reply('📭 Chưa có danh sách nào được lưu!');
    }

    const embed = new EmbedBuilder()
        .setColor('#0099FF')
        .setTitle('💾 Danh sách đã lưu')
        .setDescription(files.map((f, i) => `**${i + 1}.** ${f}`).join('\n').slice(0, 4000))
        .setFooter({ text: 'Dùng !load <tên> để tải' });

    await message.reply({ embeds: [embed] });
}

async function historyHandler(message) {
    const guildHistory = history.get(message.guild.id) || [];
    if (guildHistory.length === 0) {
        return message.reply('📜 Chưa có lịch sử phát!');
    }

    const items = guildHistory.slice(-20).reverse();
    let description = '';
    for (let i = 0; i < items.length; i++) {
        const s = items[i];
        const line = `**${i + 1}.** [${s.name}](${s.url}) - ${s.user || 'Unknown'}\n`;
        if (description.length + line.length > 3950) break;
        description += line;
    }

    const embed = new EmbedBuilder()
        .setColor('#FFA500')
        .setTitle('📜 Lịch sử phát (20 bài gần nhất)')
        .setDescription(description || 'Trống');

    await message.reply({ embeds: [embed] });
}

async function autoplayHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue) return message.reply('❌ Chưa có queue!');

    serverQueue.autoplay = !serverQueue.autoplay;

    const embed = new EmbedBuilder()
        .setColor(serverQueue.autoplay ? '#00FF00' : '#FF0000')
        .setTitle(serverQueue.autoplay ? '🔄 Autoplay: BẬT' : '🔄 Autoplay: TẮT')
        .setDescription(serverQueue.autoplay ? 'Sẽ tự động phát bài liên quan' : 'Sẽ dừng khi hết queue');

    await message.reply({ embeds: [embed] });
}

function createPlaybackControls(serverQueue) {
    const controlId = action => `music:${serverQueue.guildId}:${serverQueue.panelSessionId}:${action}`;
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(controlId('pause_btn')).setLabel('⏸️ Tạm dừng').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(controlId('resume_btn')).setLabel('▶️ Tiếp tục').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(controlId('skip_btn')).setLabel('⏭️ Qua bài').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(controlId('stop_btn')).setLabel('⏹️ Dừng').setStyle(ButtonStyle.Danger)
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(controlId('loop_btn')).setLabel('🔁 Lặp bài').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(controlId('shuffle_btn')).setLabel('🔀 Trộn bài').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(controlId('queue_btn')).setLabel('📋 Hàng đợi').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(controlId('np_btn')).setLabel('🎵 Đang phát').setStyle(ButtonStyle.Secondary)
    );
    const volumeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(controlId('volume_down_btn')).setLabel(`🔉 Âm lượng −${VOLUME_STEP_PERCENT}%`).setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(controlId('volume_up_btn')).setLabel(`🔊 Âm lượng +${VOLUME_STEP_PERCENT}%`).setStyle(ButtonStyle.Secondary)
    );
    return [row1, row2, volumeRow];
}

function updatePlaybackPanel(serverQueue, payload) {
    if (!serverQueue.playbackPanel) return;

    serverQueue.playbackPanel = serverQueue.playbackPanel.then(async panel => {
        if (panel && !serverQueue.destroyed) await panel.edit(payload);
        return panel;
    }).catch(error => {
        console.error('❌ Không cập nhật được bảng phát nhạc riêng:', error.message);
        return null;
    });
}

function finishPlaybackPanel(serverQueue, content) {
    const pendingPanel = serverQueue.playbackPanel;
    serverQueue.playbackPanel = null;
    return pendingPanel?.then(panel => panel?.edit({ content, embeds: [], components: [] })).catch(() => {});
}

async function panelHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    if (!serverQueue?.ownerId || serverQueue.ownerId !== message.author.id) {
        return sendPrivateMusicReply(message, {
            content: serverQueue?.ownerId
                ? 'Chỉ người bắt đầu phiên phát mới có quyền mở bảng điều khiển.'
                : 'Dùng `/play` hoặc `!play` để bắt đầu phiên phát và mở bảng điều khiển.',
        });
    }

    const embed = new EmbedBuilder()
        .setColor('#FF0000')
        .setTitle('🎛️ Điều khiển nhạc')
        .setDescription('Dùng `/play` để thêm bài hoặc `/search` để tìm nhạc trên SoundCloud.')
        .setFooter({ text: 'Thay đổi phát nhạc cần vai trò DJ hoặc quyền Quản lý kênh.' });

    if (serverQueue && serverQueue.songs.length > 0) {
        embed.addFields({ name: '🎵 Đang phát', value: serverQueue.songs[0].name.slice(0, 1000) });
    }

    finishPlaybackPanel(serverQueue, 'Đã mở bảng điều khiển mới.');
    serverQueue.playbackPanel = sendPrivateMusicReply(message, { embeds: [embed], components: createPlaybackControls(serverQueue) }).catch(() => null);
    await serverQueue.playbackPanel;
}

async function statsHandler(message) {
    const serverQueue = queues.get(message.guild.id);
    const guildHistory = history.get(message.guild.id) || [];
    const volPercent = Math.round((serverQueue?.volume ?? 0.5) * 100);

    const embed = new EmbedBuilder()
        .setColor('#FF0000')
        .setTitle('📊 Bot Statistics')
        .addFields(
            { name: '🎵 Đang phát', value: serverQueue?.songs[0]?.name || 'Không có', inline: false },
            { name: '📋 Trong queue', value: `${serverQueue?.songs.length || 0} bài`, inline: true },
            { name: '🔁 Loop', value: serverQueue?.loop ? 'Bật' : 'Tắt', inline: true },
            { name: '🔄 Autoplay', value: serverQueue?.autoplay ? 'Bật' : 'Tắt', inline: true },
            { name: '🔊 Volume', value: `${volPercent}%`, inline: true },
            { name: '🎨 Filter', value: serverQueue?.filter || 'normal', inline: true },
            { name: '📜 Lịch sử', value: `${guildHistory.length} bài`, inline: true },
            { name: '⏱️ Uptime', value: formatUptime(process.uptime()), inline: true }
        );

    await message.reply({ embeds: [embed] });
}

async function helpHandler(message) {
    const embed = new EmbedBuilder()
        .setColor('#FF0000')
        .setTitle('🎵 MUSIC BOT PRO - HƯỚNG DẪN')
        .setDescription(`Gõ \`/\` để xem menu lệnh. Gõ \`!\` hoặc dùng \`/panel\` để mở bảng nút.\nVai trò điều khiển: \`${DJ_ROLE_NAME}\`.`)
        .addFields(
            {
                name: '📌 PHÁT NHẠC',
                value: '`!play <tên/link>` (`!p`) - Phát nhạc/playlist\n`!search <từ khóa>` - Tìm kiếm',
                inline: false,
            },
            {
                name: '📋 QUẢN LÝ',
                value: '`!queue` (`!q`) - Danh sách phát\n`!np` - Bài đang phát\n`!remove <số>` - Xóa bài\n`!history` - Lịch sử',
                inline: false,
            },
            {
                name: '🎛️ ĐIỀU KHIỂN',
                value: '`!pause` - Tạm dừng\n`!resume` - Tiếp tục\n`!skip` (`!s`) - Bỏ qua\n`!shuffle` - Trộn\n`!loop` - Lặp\n`!stop` - Dừng',
                inline: false,
            },
            {
                name: '🎨 HIỆU ỨNG',
                value: '`!filter <tên>` - Audio filter\n`!volume <0-200>` (`!vol`) - Âm lượng',
                inline: false,
            },
            {
                name: '💾 LƯU TRỮ',
                value: '`!save <tên>` - Lưu queue\n`!load <tên>` - Tải queue\n`!saved` - DS đã lưu',
                inline: false,
            },
            {
                name: '🔄 TỰ ĐỘNG',
                value: '`!autoplay` - Bật/tắt tự động phát\n`!panel` - Bảng điều khiển\n`!stats` - Thống kê',
                inline: false,
            }
        )
        .setFooter({ text: 'Powered by SoundCloud | Made with ❤️' });

    await message.reply({ embeds: [embed] });
}

// ============ CÁC HÀM HỖ TRỢ ============

function hasDJMemberPermission(member) {
    if (!member) return false;
    if (member.permissions.has(PermissionFlagsBits.ManageChannels)) return true;
    return member.roles.cache.some((r) => r.name === DJ_ROLE_NAME);
}

function hasDJPermission(message) {
    return hasDJMemberPermission(message.member);
}

function shuffleUpcomingSongs(serverQueue) {
    const current = serverQueue.songs.shift();
    for (let i = serverQueue.songs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [serverQueue.songs[i], serverQueue.songs[j]] = [serverQueue.songs[j], serverQueue.songs[i]];
    }
    serverQueue.songs.unshift(current);
}

function getOrCreateQueue(message, voiceChannel) {
    const guildId = message.guild.id;
    if (!queues.has(guildId)) {
        queues.set(guildId, {
            guildId,
            textChannel: message.channel,
            playbackPanel: null,
            ownerId: null,
            panelSessionId: null,
            voiceChannel: voiceChannel || message.member.voice.channel,
            connection: null,
            player: null,
            resource: null,
            currentStream: null,
            currentFfmpeg: null,
            songs: [],
            volume: 0.5,
            loop: false,
            autoplay: true,
            autoplayAttempts: [],
            filter: 'normal',
            isPlaying: false,
            isLoading: false,
            replayCurrent: false,
            skipOnce: false,
            hadError: false,
            destroyed: false,
            playToken: 0,
            consecutiveErrors: 0,
            idleTimer: null,
        });
    }
    return queues.get(guildId);
}

function clearIdleTimer(serverQueue) {
    if (serverQueue?.idleTimer) {
        clearTimeout(serverQueue.idleTimer);
        serverQueue.idleTimer = null;
    }
}

function destroyActiveAudio(serverQueue) {
    if (!serverQueue) return;

    if (serverQueue.currentFfmpeg) {
        try {
            serverQueue.currentFfmpeg.kill('SIGKILL');
        } catch {}
        serverQueue.currentFfmpeg = null;
    }

    if (serverQueue.currentStream) {
        try {
            if (!serverQueue.currentStream.destroyed) {
                serverQueue.currentStream.destroy();
            }
        } catch {}
        serverQueue.currentStream = null;
    }

    serverQueue.resource = null;
}

function cleanupQueue(guildId, panelStatus = '⏹️ Đã dừng phát nhạc.') {
    const serverQueue = queues.get(guildId);
    if (!serverQueue) return;

    serverQueue.destroyed = true;
    finishPlaybackPanel(serverQueue, panelStatus);
    serverQueue.playToken++;
    serverQueue.songs = [];
    clearIdleTimer(serverQueue);
    destroyActiveAudio(serverQueue);

    if (serverQueue.player) {
        try {
            serverQueue.player.removeAllListeners();
            serverQueue.player.stop(true);
        } catch {}
        serverQueue.player = null;
    }

    if (serverQueue.connection) {
        try {
            serverQueue.connection.removeAllListeners();
            if (serverQueue.connection.state.status !== VoiceConnectionStatus.Destroyed) {
                serverQueue.connection.destroy();
            }
        } catch {}
        serverQueue.connection = null;
    }

    queues.delete(guildId);
}

function addToHistory(guildId, song) {
    if (!song) return;
    if (!history.has(guildId)) {
        history.set(guildId, []);
    }
    const guildHistory = history.get(guildId);
    const url = song.permalink || song.url;
    const last = guildHistory[guildHistory.length - 1];
    if (last && last.url === url) return;

    guildHistory.push({
        id: song.id,
        name: song.name,
        url,
        user: song.user?.name,
        ...getAutoplayStyle(song),
        duration: song.durationRaw,
        playedAt: new Date().toISOString(),
    });

    if (guildHistory.length > HISTORY_LIMIT) {
        guildHistory.shift();
    }
}

function createQueueEmbed(serverQueue) {
    let description = '';
    for (let i = 0; i < serverQueue.songs.length; i++) {
        const song = serverQueue.songs[i];
        const prefix = i === 0 ? '▶️ ' : `${i}. `;
        const line = `${prefix}[${song.name}](${song.permalink || song.url}) | \`${song.durationRaw || 'N/A'}\`\n`;
        if (description.length + line.length > 3950) {
            description += `... và ${serverQueue.songs.length - i} bài nữa`;
            break;
        }
        description += line;
    }

    return new EmbedBuilder()
        .setColor('#0099FF')
        .setTitle('📋 Danh sách phát')
        .setDescription(description || 'Trống')
        .addFields(
            { name: '📊 Tổng số bài', value: `${serverQueue.songs.length}`, inline: true },
            { name: '🔁 Loop', value: serverQueue.loop ? 'Bật' : 'Tắt', inline: true },
            { name: '🔄 Autoplay', value: serverQueue.autoplay ? 'Bật' : 'Tắt', inline: true }
        );
}

function createNPEmbed(serverQueue) {
    const song = serverQueue.songs[0];
    const volPercent = Math.round((serverQueue.volume ?? 0.5) * 100);

    return new EmbedBuilder()
        .setColor('#FF0000')
        .setTitle('🎵 Đang phát')
        .setDescription(`[${song.name}](${song.permalink || song.url})`)
        .addFields(
            { name: '👤 Nghệ sĩ', value: song.user?.name || 'Unknown', inline: true },
            { name: '⏱️ Thời lượng', value: song.durationRaw || 'N/A', inline: true },
            { name: '🔊 Volume', value: `${volPercent}%`, inline: true },
            { name: '🎨 Filter', value: serverQueue.filter || 'normal', inline: true },
            { name: '🔁 Loop', value: serverQueue.loop ? 'Bật' : 'Tắt', inline: true },
            { name: '🔄 Autoplay', value: serverQueue.autoplay ? 'Bật' : 'Tắt', inline: true }
        )
        .setThumbnail(song.thumbnail?.url || null);
}

function setupConnectionAndPlayer(guildId, serverQueue, connection) {
    // Gắn listener connection 1 lần
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
                entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
            ]);
        } catch {
            if (queues.get(guildId) === serverQueue) {
                console.log(`🔌 Mất kết nối voice ở guild ${guildId}, dọn queue.`);
                cleanupQueue(guildId);
            }
        }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
        if (queues.get(guildId) === serverQueue && !serverQueue.destroyed) {
            cleanupQueue(guildId);
        }
    });

    // Tạo player + gắn listener duy nhất 1 lần
    const player = createAudioPlayer({
        behaviors: {
            noSubscriber: NoSubscriberBehavior.Pause,
        },
    });

    connection.subscribe(player);
    serverQueue.player = player;

    player.on(AudioPlayerStatus.Playing, () => {
        if (queues.get(guildId) !== serverQueue) return;
        serverQueue.isPlaying = true;
        serverQueue.consecutiveErrors = 0;
    });

    player.on(AudioPlayerStatus.Idle, () => {
        if (queues.get(guildId) !== serverQueue || serverQueue.destroyed) return;
        serverQueue.isPlaying = false;
        destroyActiveAudio(serverQueue);

        if (serverQueue.replayCurrent) {
            serverQueue.replayCurrent = false;
            playSong(guildId);
            return;
        }

        if (serverQueue.hadError) {
            serverQueue.hadError = false;
            serverQueue.songs.shift();

            if (serverQueue.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                serverQueue.textChannel
                    ?.send(`⚠️ Lỗi liên tiếp ${MAX_CONSECUTIVE_ERRORS} lần, tạm dừng để tránh lặp vô hạn.`)
                    .catch(() => {});
                cleanupQueue(guildId);
                return;
            }

            setTimeout(() => {
                if (queues.get(guildId) === serverQueue && !serverQueue.destroyed) {
                    playSong(guildId);
                }
            }, 1_000);
            return;
        }

        if (serverQueue.songs.length > 0) {
            if (serverQueue.skipOnce) {
                serverQueue.skipOnce = false;
                serverQueue.songs.shift();
            } else if (serverQueue.loop) {
                const currentSong = serverQueue.songs.shift();
                serverQueue.songs.push(currentSong);
            } else {
                serverQueue.songs.shift();
            }
        }

        playSong(guildId);
    });

    player.on('error', (error) => {
        if (queues.get(guildId) !== serverQueue || serverQueue.destroyed) return;
        console.error('❌ Player error:', error.message);
        serverQueue.isPlaying = false;
        destroyActiveAudio(serverQueue);

        const failedSong = serverQueue.songs[0];
        serverQueue.textChannel
            ?.send(`❌ Lỗi phát: \`${failedSong?.name || 'Unknown'}\``)
            .catch(() => {});

        // Không shift() và không gọi playSong() ở đây — để Idle xử lý tránh double-shift
        serverQueue.hadError = true;
        serverQueue.consecutiveErrors++;
    });
}

async function joinAndPlay(message, voiceChannel) {
    const guildId = message.guild.id;
    const serverQueue = queues.get(guildId);
    if (!serverQueue) return;

    try {
        const connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId,
            adapterCreator: message.guild.voiceAdapterCreator,
            selfDeaf: true,
        });

        serverQueue.connection = connection;
        setupConnectionAndPlayer(guildId, serverQueue, connection);

        await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
        if (queues.get(guildId) !== serverQueue || serverQueue.connection !== connection) return;
        playSong(guildId);
    } catch (error) {
        console.error('❌ Lỗi kết nối voice:', error.message);
        if (queues.get(guildId) !== serverQueue) return;
        const errorText = '❌ Không thể kết nối vào kênh thoại!';
        const hasPanel = Boolean(serverQueue.playbackPanel);
        cleanupQueue(guildId, errorText);
        if (!hasPanel) await message.reply(errorText).catch(() => {});
    }
}

// ============ HÀM LẤY STREAM SOUNDCLOUD (ĐÃ TỐI ƯU) ============
const isSoundCloudWebUrl = (u) =>
    typeof u === 'string' && /^https?:\/\/((m|www)\.)?soundcloud\.com\//.test(u);

function attachStreamErrorHandler(stream, label) {
    if (stream && typeof stream.on === 'function') {
        stream.on('error', (err) => {
            console.warn(`⚠️ [${label}] Stream error: ${err.message}`);
        });
    }
    return stream;
}

async function tryScdlDownload(url, songName) {
    let clientId = SC_CLIENT_ID || (await refreshSoundCloudClientId());
    if (!clientId) {
        throw new Error('Không có SoundCloud client_id hợp lệ');
    }

    try {
        console.log(`🎵 [scdl] Thử stream: ${url}`);
        const stream = await scdl.download(url, clientId);
        if (stream) {
            console.log(`✅ [scdl] Stream thành công: ${songName}`);
            return { stream: attachStreamErrorHandler(stream, 'scdl'), type: StreamType.Arbitrary };
        }
    } catch (err) {
        console.log(`❌ [scdl] Lỗi stream ${url}: ${err.message}`);
        if (isLikelyClientIdError(err)) {
            const newId = await refreshSoundCloudClientId(true);
            if (newId && newId !== clientId) {
                console.log('🔄 [scdl] Thử lại với client_id mới...');
                const retryStream = await scdl.download(url, newId);
                if (retryStream) {
                    console.log(`✅ [scdl] Stream thành công sau khi refresh: ${songName}`);
                    return {
                        stream: attachStreamErrorHandler(retryStream, 'scdl-retry'),
                        type: StreamType.Arbitrary,
                    };
                }
            }
        }
        throw err;
    }
    return null;
}

async function getSoundCloudStream(song, serverQueue, allowReplacement = true) {
    const urlsToTry = [...new Set(
        [song.permalink, song.url].filter(isSoundCloudWebUrl)
    )];

    // 1. Thử scdl với URL web hợp lệ
    for (const url of urlsToTry) {
        try {
            const res = await tryScdlDownload(url, song.name);
            if (res) return res;
        } catch {
            // Đã log trong tryScdlDownload, thử phương án kế tiếp
        }
    }

    // 2. Thử play-dl trực tiếp trước khi search lại (nhanh và nhẹ hơn)
    const fallbackUrls = [...new Set([...urlsToTry, song.url].filter(Boolean))];
    for (const url of fallbackUrls) {
        try {
            console.log(`🎵 [play-dl] Thử stream: ${url}`);
            const st = await play.stream(url, { discordPlayerCompatibility: true });
            if (st?.stream) {
                console.log(`✅ [play-dl] Stream thành công: ${song.name}`);
                return {
                    stream: attachStreamErrorHandler(st.stream, 'play-dl'),
                    type: st.type || StreamType.Arbitrary,
                };
            }
        } catch (err) {
            console.log(`❌ [play-dl] Lỗi stream ${url}: ${err.message}`);
            if (isLikelyClientIdError(err)) {
                await refreshSoundCloudClientId(true);
            }
        }
    }

    if (!allowReplacement) return null;

    // 3. Nếu URL là API URL hoặc track gốc chết -> tìm lại permalink khác
    try {
        console.log(`🔍 Tìm lại bài tương tự cho: "${song.name}"`);
        const searchQuery = `${song.name} ${song.user?.name || ''}`.trim();
        const searchResults = await play.search(searchQuery, {
            source: { soundcloud: 'tracks' },
            limit: 5,
        });

        for (const result of searchResults || []) {
            const candidateUrl = result.permalink || result.url;
            if (!isSoundCloudWebUrl(candidateUrl)) continue;
            if (urlsToTry.includes(candidateUrl)) continue;

            try {
                const res = await tryScdlDownload(candidateUrl, result.name);
                if (res) {
                    if (serverQueue?.songs?.[0] === song) {
                        serverQueue.songs[0] = result;
                    }
                    return res;
                }
            } catch {
                // Thử candidate tiếp theo
            }
        }
    } catch (e) {
        console.log(`❌ Lỗi tìm lại bài hát: ${e.message}`);
    }

    return null;
}

// Áp dụng FFmpeg audio filter thật (chỉ spawn ffmpeg khi filter !== 'normal')
function applyFfmpegFilterIfNeeded(streamData, filterName, serverQueue) {
    const filterExpr = filters[filterName];
    if (!filterExpr) return streamData;

    const ffmpeg = spawn(
        resolvedFfmpegPath,
        [
            '-hide_banner',
            '-loglevel', 'error',
            '-i', 'pipe:0',
            '-af', filterExpr,
            '-f', 's16le',
            '-ar', '48000',
            '-ac', '2',
            'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    ffmpeg.on('error', (err) => {
        console.error('❌ FFmpeg error:', err.message);
    });
    ffmpeg.stderr?.on('data', (chunk) => {
        console.warn('⚠️ FFmpeg stderr:', chunk.toString().trim());
    });
    ffmpeg.stdin?.on('error', () => {
        // Bỏ qua EPIPE khi dừng/skip bài
    });

    streamData.stream.on('error', () => {
        try { ffmpeg.kill('SIGKILL'); } catch {}
    });

    streamData.stream.pipe(ffmpeg.stdin);
    serverQueue.currentFfmpeg = ffmpeg;

    return {
        stream: attachStreamErrorHandler(ffmpeg.stdout, 'ffmpeg-out'),
        type: StreamType.Raw,
    };
}

function normalizeAutoplayTitle(title = '') {
    return title.normalize('NFKD').replace(/\p{M}/gu, '')
        .toLowerCase().replace(/đ/g, 'd').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function getAutoplayStyle(track) {
    const label = [track.name, track.permalink, track.publisher?.artist].filter(Boolean).join(' ');
    const text = normalizeAutoplayTitle(label);
    const vinahouse = /\bvina\s?house\b/.test(text);
    const vietnamese = vinahouse || /[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/iu.test(label.normalize('NFC')) ||
        /\b(nhac viet|nhac tre|viet nam|vietnam|viet remix|remix viet|vn remix|remix vn|v pop|vpop|tinh yeu|yeu em|yeu anh|em oi|anh oi|dinh menh|ngay mai|noi buon)\b/.test(text);
    return {
        vietnamese,
        remix: vinahouse || /\bre\s?mix\b/.test(text),
    };
}

function isSameAutoplayTrack(first, second) {
    if (first.id != null && second.id != null && String(first.id) === String(second.id)) return true;

    const firstUrl = (first.permalink || first.url)?.split(/[?#]/, 1)[0].replace(/\/$/, '');
    const secondUrl = (second.permalink || second.url)?.split(/[?#]/, 1)[0].replace(/\/$/, '');
    if (firstUrl && firstUrl === secondUrl) return true;

    const firstTitle = normalizeAutoplayTitle(first.name);
    const secondTitle = normalizeAutoplayTitle(second.name);
    if (!firstTitle || !secondTitle) return false;
    if (firstTitle === secondTitle) return true;

    const [shorter, longer] = firstTitle.length < secondTitle.length
        ? [firstTitle, secondTitle] : [secondTitle, firstTitle];
    return shorter.split(' ').length >= 3 && ` ${longer} `.includes(` ${shorter} `);
}

async function pickAutoplayTrack(guildId, attempted) {
    const guildHistory = history.get(guildId) || [];
    const lastSong = guildHistory[guildHistory.length - 1];
    if (!lastSong?.name) return null;

    const recent = guildHistory.slice(-15);
    const vietnameseRemix = lastSong.vietnamese && lastSong.remix;
    const queries = vietnameseRemix
        ? ['nhạc Việt remix', 'Vinahouse', 'Vpop remix', lastSong.user]
        : [lastSong.user, lastSong.vietnamese ? 'nhạc Việt' : null, lastSong.name];
    let fallback = null;
    for (const query of new Set(queries.filter(Boolean))) {
        const results = await play.search(query, { source: { soundcloud: 'tracks' }, limit: 12 });
        const alternatives = (results || []).filter(track => {
            if (!(track.permalink || track.url) || isSameAutoplayTrack(track, lastSong) ||
                attempted.some(failed => isSameAutoplayTrack(track, failed))) return false;

            if (!lastSong.vietnamese) return true;
            const style = getAutoplayStyle(track);
            return style.vietnamese && (!vietnameseRemix || style.remix);
        });
        const fresh = alternatives.filter(track => !recent.some(song => isSameAutoplayTrack(track, song)));
        if (fresh.length > 0) return fresh[Math.floor(Math.random() * fresh.length)];
        fallback ??= alternatives[0] ?? null;
    }
    return fallback;
}

async function playSong(guildId) {
    const serverQueue = queues.get(guildId);
    if (!serverQueue || serverQueue.destroyed || serverQueue.isLoading || serverQueue.isPlaying) return;

    const myToken = ++serverQueue.playToken;
    clearIdleTimer(serverQueue);
    serverQueue.isLoading = true;

    const isStale = () =>
        serverQueue.destroyed ||
        queues.get(guildId) !== serverQueue ||
        serverQueue.playToken !== myToken;

    try {
        // Queue trống -> kiểm tra Autoplay
        if (serverQueue.songs.length === 0) {
            if (serverQueue.autoplay && serverQueue.consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
                try {
                    const nextTrack = await pickAutoplayTrack(guildId, serverQueue.autoplayAttempts);
                    if (isStale()) return;

                    if (nextTrack && serverQueue.autoplay && serverQueue.songs.length === 0) {
                        serverQueue.songs.push(nextTrack);
                        serverQueue.autoplayAttempts.push(nextTrack);
                    }
                } catch (e) {
                    console.error('❌ Lỗi autoplay:', e.message);
                }
            }

            if (serverQueue.songs.length === 0) {
                serverQueue.isLoading = false;
                serverQueue.isPlaying = false;
                finishPlaybackPanel(serverQueue, serverQueue.autoplay
                    ? '📭 Hàng đợi đã hết. Autoplay chưa tìm được bài khác phù hợp.'
                    : '📭 Hàng đợi đã hết bài.');
                serverQueue.autoplayAttempts.length = 0;
                serverQueue.ownerId = null;
                serverQueue.panelSessionId = null;
                serverQueue.idleTimer = setTimeout(() => {
                    const currentQueue = queues.get(guildId);
                    if (currentQueue === serverQueue && currentQueue.songs.length === 0) {
                        console.log(`⏰ Hết thời gian chờ ở guild ${guildId}, rời kênh.`);
                        cleanupQueue(guildId);
                    }
                }, IDLE_DISCONNECT_MS);
                return;
            }
        }

        const song = serverQueue.songs[0];
        if (!song) {
            serverQueue.isLoading = false;
            return;
        }

        const rawStreamData = await getSoundCloudStream(song, serverQueue, !serverQueue.autoplayAttempts.includes(song));

        // Kiểm tra lại xem queue có bị !stop / !skip / đổi bài trong lúc chờ await không
        if (isStale()) {
            try {
                if (rawStreamData?.stream && !rawStreamData.stream.destroyed) {
                    rawStreamData.stream.destroy();
                }
            } catch {}
            return;
        }

        if (!rawStreamData?.stream) {
            console.error(`❌ Không stream được bài: ${song.name} | URL: ${song.permalink || song.url}`);
            throw new Error('Không thể stream bài hát này. Bài hát có thể đã bị xóa hoặc không khả dụng.');
        }

        destroyActiveAudio(serverQueue);
        serverQueue.currentStream = rawStreamData.stream;

        const finalStreamData = applyFfmpegFilterIfNeeded(rawStreamData, serverQueue.filter, serverQueue);

        const resource = createAudioResource(finalStreamData.stream, {
            inputType: finalStreamData.type,
            inlineVolume: true,
        });

        if (!resource) {
            throw new Error('Không thể tạo audio resource');
        }

        const currentVolume = serverQueue.volume ?? 0.5;
        if (resource.volume) {
            resource.volume.setVolume(currentVolume);
        }

        serverQueue.resource = resource;

        if (!serverQueue.player || !serverQueue.connection) {
            throw new Error('Không có player hoặc kết nối voice channel');
        }

        // Cập nhật bài hiện tại (có thể đã đổi permalink sau bước tìm lại)
        const activeSong = serverQueue.songs[0] || song;

        const embed = new EmbedBuilder()
            .setColor('#FF0000')
            .setTitle('▶️ Đang phát')
            .setDescription(`[${activeSong.name}](${activeSong.permalink || activeSong.url})`)
            .addFields(
                { name: '👤 Nghệ sĩ', value: activeSong.user?.name || 'Unknown', inline: true },
                { name: '⏱️ Thời lượng', value: activeSong.durationRaw || 'N/A', inline: true },
                { name: '🎨 Filter', value: serverQueue.filter || 'normal', inline: true }
            )
            .setThumbnail(activeSong.thumbnail?.url || null);

        serverQueue.isLoading = false;
        serverQueue.isPlaying = true;
        serverQueue.player.play(resource);
        serverQueue.autoplayAttempts.length = 0;

        updatePlaybackPanel(serverQueue, { content: null, embeds: [embed], components: createPlaybackControls(serverQueue) });
        addToHistory(guildId, activeSong);
    } catch (error) {
        if (isStale()) return;

        serverQueue.isLoading = false;
        serverQueue.isPlaying = false;
        destroyActiveAudio(serverQueue);

        const failedSong = serverQueue.songs[0];
        console.error('❌ Lỗi playSong:', error.message);

        if (failedSong) {
            const tip = (failedSong.name || '').split(' ').slice(0, 3).join(' ');
            updatePlaybackPanel(serverQueue, {
                content: `❌ **Bỏ qua:** \`${failedSong.name}\`\n` +
                    `> 📝 Lý do: ${error.message}\n` +
                    `> 💡 Mẹo: Thử \`!search ${tip}\` để tìm bản khác`,
                embeds: [],
                components: [],
            });
        }

        serverQueue.consecutiveErrors++;
        serverQueue.songs.shift();
        if (serverQueue.songs.length === 0 && !serverQueue.autoplay) {
            serverQueue.playbackPanel = null;
            serverQueue.ownerId = null;
            serverQueue.panelSessionId = null;
        }

        if (serverQueue.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            serverQueue.textChannel
                ?.send(`⚠️ Lỗi liên tiếp ${MAX_CONSECUTIVE_ERRORS} lần, dừng queue để tránh lặp vô hạn.`)
                .catch(() => {});
            cleanupQueue(guildId);
            return;
        }

        setTimeout(() => {
            if (queues.get(guildId) === serverQueue && !serverQueue.destroyed) {
                playSong(guildId);
            }
        }, 1_000);
    }
}

function formatUptime(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);

    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    parts.push(`${secs}s`);

    return parts.join(' ');
}

// ============ CHỐNG CRASH & GRACEFUL SHUTDOWN (RENDER) ============
process.on('unhandledRejection', (reason) => {
    console.error('❌ Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught Exception:', err);
});

async function shutdown(signal, exitCode = 0) {
    console.log(`🛑 Nhận tín hiệu ${signal}, đang dọn dẹp...`);
    for (const guildId of [...queues.keys()]) {
        cleanupQueue(guildId);
    }
    server.close(() => {
        client.destroy();
        process.exit(exitCode);
    });
    setTimeout(() => process.exit(1), 5_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ============ KHỞI ĐỘNG ============
client.login(DISCORD_TOKEN).then(() => {
    refreshSoundCloudClientId(true).catch(error => {
        console.error('❌ Không khởi tạo được SoundCloud:', error.message);
    });
}).catch(error => {
    console.error('❌ Không đăng nhập được Discord:', error.message);
    shutdown('Discord login failed', 1);
});
