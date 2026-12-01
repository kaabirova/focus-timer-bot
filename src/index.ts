import 'dotenv/config';
import { Bot, InlineKeyboard } from 'grammy';
import cron from 'node-cron';
import {
    fetchLogHistory,
    fetchTodayTasks,
    getTodayDateString,
    getTodayDayKey,
    logCompletedTask,
} from './sheets.js';
import {
    ActiveTimerState,
    addHistoryRecord,
    AppState,
    HistoryRecord,
    loadState,
    saveState,
} from './storage.js';
import { formatSeconds } from './timer.js';

const bot = new Bot(process.env.BOT_TOKEN!);
const MY_CHAT_ID = Number(process.env.CHAT_ID);
const TZ = process.env.TIMEZONE || 'Asia/Almaty';

interface BotTimer extends ActiveTimerState {
    chatId: number;
}

interface BotAppState extends Omit<AppState, 'activeTimer'> {
    activeTimer: BotTimer | null;
}

let state: BotAppState = {
    currentDate: getTodayDateString(TZ),
    tasks: [],
    activeTimer: null,
    history: [],
};

let intervalHandle: NodeJS.Timeout | null = null;

// --- Вспомогательные функции ---

function formatMinutes(totalMinutes: number): string {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) return `${minutes} мин`;
    if (minutes === 0) return `${hours} ч`;
    return `${hours} ч ${minutes} мин`;
}

// --- Клавиатуры и тексты ---

function buildTasksKeyboard() {
    const kb = new InlineKeyboard();
    for (const task of state.tasks) {
        const icon = task.completed ? '✅' : '⬜';
        kb.text(`${icon} ${task.title}`, `pick:${task.id}`).row();
    }
    kb.text('🔄 Обновить из таблицы', 'reload_sheet');
    return kb;
}

function buildTasksMessage() {
    const doneCount = state.tasks.filter((t) => t.completed).length;
    const list = state.tasks
        .map(
            (t, i) =>
                `${i + 1}. ${t.completed ? '✅' : '⬜'} ${t.title} — *${t.durationMinutes} мин*`
        )
        .join('\n');

    return (
        `📋 **План на сегодня** (${doneCount}/${state.tasks.length})\n` +
        `Выбери задание, чтобы запустить таймер:\n\n` +
        `${list || 'Задач на сегодня нет.'}`
    );
}

function buildTimerKeyboard(paused: boolean) {
    const kb = new InlineKeyboard();
    if (paused) {
        kb.text('▶️ Продолжить', 'timer:resume');
    } else {
        kb.text('⏸ Пауза', 'timer:pause');
    }
    kb.text('⏹ Отменить', 'timer:cancel');
    return kb;
}

function buildTimerMessage(timer: BotTimer) {
    const statusLine = timer.isPaused ? '⏸ **На паузе**' : '⏳ **Таймер идёт**';
    const safeSec = Number.isFinite(timer.remainingSeconds)
        ? Math.max(0, Math.floor(timer.remainingSeconds))
        : 0;

    return (
        `🎯 **${timer.taskTitle}**\n` +
        `${statusLine}\n` +
        `Осталось: \`${formatSeconds(safeSec)}\``
    );
}

// --- Управление таймером ---

function stopInterval() {
    if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
    }
}

async function updateTimerCard() {
    const t = state.activeTimer;
    if (!t || !t.messageId) return;
    try {
        await bot.api.editMessageText(t.chatId, t.messageId, buildTimerMessage(t), {
            parse_mode: 'Markdown',
            reply_markup: buildTimerKeyboard(t.isPaused),
        });
    } catch {
        // Игнорируем, если текст не изменился
    }
}

async function completeCurrentTask() {
    const t = state.activeTimer;
    if (!t) return;

    stopInterval();

    const task = state.tasks.find((item) => item.id === t.taskId);
    if (task) {
        task.completed = true;
    }

    const minutes = task?.durationMinutes ?? Math.max(1, Math.round(t.totalSeconds / 60));
    const todayStr = getTodayDateString(TZ);
    const dayKey = getTodayDayKey(TZ);

    state.activeTimer = null;

    // 1. Сохраняем в локальный state.json для мгновенной статистики
    addHistoryRecord(state, {
        date: todayStr,
        dayOfWeek: dayKey,
        title: t.taskTitle,
        minutes,
    });

    // 2. Дублируем запись в Google Таблицу на лист "Лог"
    await logCompletedTask(todayStr, dayKey, t.taskTitle, minutes);

    if (t.messageId) {
        try {
            await bot.api.editMessageText(
                t.chatId,
                t.messageId,
                `🎉 **Задание выполнено!**\n«${t.taskTitle}» отмечено галочкой ✅`,
                { parse_mode: 'Markdown' }
            );
        } catch {
            // Fallback, если сообщение нельзя отредактировать
        }
    }

    await bot.api.sendMessage(t.chatId, buildTasksMessage(), {
        parse_mode: 'Markdown',
        reply_markup: buildTasksKeyboard(),
    });
}

function startTickLoop() {
    stopInterval();
    let secCounter = 0;

    intervalHandle = setInterval(async () => {
        const t = state.activeTimer;
        if (!t || t.isPaused) return;

        t.remainingSeconds -= 1;
        secCounter += 1;

        if (t.remainingSeconds <= 0) {
            await completeCurrentTask();
            return;
        }

        // Сохраняем в файл и обновляем сообщение каждые 20 секунд (защита от лимитов Telegram)
        if (secCounter >= 20) {
            secCounter = 0;
            saveState(state);
            await updateTimerCard();
        }
    }, 1000);
}

// --- Загрузка / инициализация дня ---

async function ensureTodayTasks(forceReload = false) {
    const todayStr = getTodayDateString(TZ);
    if (!forceReload && state.currentDate === todayStr && state.tasks.length > 0) {
        return;
    }

    const freshTasks = await fetchTodayTasks(TZ);
    state = {
        currentDate: todayStr,
        tasks: freshTasks,
        activeTimer: null,
        history: state.history ?? [],
    };
    saveState(state);
}

async function sendTodayMenu(chatId: number, forceReload = false) {
    await ensureTodayTasks(forceReload);
    await bot.api.sendMessage(chatId, buildTasksMessage(), {
        parse_mode: 'Markdown',
        reply_markup: buildTasksKeyboard(),
    });
}

// --- Команды и обработчики ---

bot.command('start', async (ctx) => {
    if (ctx.chat.id !== MY_CHAT_ID) return;
    await sendTodayMenu(ctx.chat.id);
});

bot.command('tasks', async (ctx) => {
    if (ctx.chat.id !== MY_CHAT_ID) return;
    await sendTodayMenu(ctx.chat.id);
});

bot.command('stats', async (ctx) => {
    if (ctx.chat.id !== MY_CHAT_ID) return;

    let history: HistoryRecord[] = Array.isArray(state.history) ? state.history : [];

    if (history.length === 0) {
        try {
            const cloudHistory = await fetchLogHistory();
            if (cloudHistory.length > 0) {
                history = cloudHistory;
                state.history = cloudHistory;
                saveState(state);
            }
        } catch (err) {
            console.error('Не удалось подтянуть историю из листа "Лог":', err);
        }
    }

    const todayStr = getTodayDateString(TZ);
    const sevenDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const weekCutoff = new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(sevenDaysAgo);

    const todayRecords = history.filter((r) => r.date === todayStr);
    const weekRecords = history.filter((r) => r.date >= weekCutoff);

    const todayMinutes = todayRecords.reduce((sum, r) => sum + r.minutes, 0);
    const weekMinutes = weekRecords.reduce((sum, r) => sum + r.minutes, 0);
    const totalMinutes = history.reduce((sum, r) => sum + r.minutes, 0);

    const counts = new Map<string, number>();
    for (const r of weekRecords) {
        counts.set(r.title, (counts.get(r.title) || 0) + 1);
    }
    const topTasks = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3);

    const plannedToday = state.tasks.length;
    const doneToday = state.tasks.filter((t) => t.completed).length;

    let message =
        `📊 **Статистика фокуса**\n\n` +
        `**Сегодня (${todayStr}):**\n` +
        `• Выполнено: ${doneToday} из ${plannedToday} задач\n` +
        `• Время фокуса: ${formatMinutes(todayMinutes)}\n\n` +
        `**За последние 7 дней:**\n` +
        `• Закрыто задач: ${weekRecords.length}\n` +
        `• Время фокуса: ${formatMinutes(weekMinutes)}\n\n` +
        `**За всё время:** ${history.length} задач (${formatMinutes(totalMinutes)})`;

    if (topTasks.length > 0) {
        message += `\n\n🏆 **Топ задач за неделю:**\n`;
        topTasks.forEach(([title, count], idx) => {
            message += `${idx + 1}. ${title} — ${count} раз(а)\n`;
        });
    }

    await ctx.reply(message, { parse_mode: 'Markdown' });
});

bot.on('callback_query:data', async (ctx) => {
    if (ctx.chat?.id !== MY_CHAT_ID) return;
    const data = ctx.callbackQuery.data;

    // Перечитать таблицу заново
    if (data === 'reload_sheet') {
        stopInterval();
        await sendTodayMenu(ctx.chat.id, true);
        await ctx.answerCallbackQuery({ text: 'Таблица обновлена!' });
        return;
    }

    // Выбор задачи и запуск таймера
    if (data.startsWith('pick:')) {
        const taskId = data.replace('pick:', '');
        const task = state.tasks.find((t) => t.id === taskId);
        if (!task) {
            await ctx.answerCallbackQuery({ text: 'Задача не найдена' });
            return;
        }

        if (state.activeTimer) {
            await ctx.answerCallbackQuery({
                text: 'Сначала поставь на паузу или отмени текущий таймер!',
                show_alert: true,
            });
            return;
        }

        const totalSeconds = task.durationMinutes * 60;
        const tempTimer: BotTimer = {
            taskId: task.id,
            taskTitle: task.title,
            totalSeconds,
            remainingSeconds: totalSeconds,
            isPaused: false,
            chatId: ctx.chat.id,
            messageId: 0,
        };

        const msg = await ctx.reply(buildTimerMessage(tempTimer), {
            parse_mode: 'Markdown',
            reply_markup: buildTimerKeyboard(false),
        });

        tempTimer.messageId = msg.message_id;
        state.activeTimer = tempTimer;
        saveState(state);

        startTickLoop();
        await ctx.answerCallbackQuery({ text: `Запущено на ${task.durationMinutes} мин` });
        return;
    }

    // Пауза
    if (data === 'timer:pause' && state.activeTimer) {
        state.activeTimer.isPaused = true;
        saveState(state);
        await updateTimerCard();
        await ctx.answerCallbackQuery({ text: 'Пауза' });
        return;
    }

    // Продолжить
    if (data === 'timer:resume' && state.activeTimer) {
        state.activeTimer.isPaused = false;
        saveState(state);
        await updateTimerCard();
        await ctx.answerCallbackQuery({ text: 'Продолжаем!' });
        return;
    }

    // Отменить таймер
    if (data === 'timer:cancel' && state.activeTimer) {
        const t = state.activeTimer;
        stopInterval();
        state.activeTimer = null;
        saveState(state);

        if (t.messageId) {
            await bot.api.editMessageText(
                t.chatId,
                t.messageId,
                `⏹ Таймер по задаче «${t.taskTitle}» отменён.`
            );
        }
        await ctx.answerCallbackQuery({ text: 'Отменено' });
        return;
    }
});

bot.catch((err) => {
    console.error('Ошибка в работе бота:', err.error);
});

// Автоматическая отправка списка задач каждое утро в 09:00
cron.schedule(
    '0 9 * * *',
    () => {
        sendTodayMenu(MY_CHAT_ID, true);
    },
    { timezone: TZ }
);

// --- Запуск приложения и восстановление состояния ---

async function bootstrap() {
    const todayStr = getTodayDateString(TZ);
    const saved = loadState(todayStr);

    state = {
        currentDate: saved.currentDate,
        tasks: saved.tasks,
        activeTimer: saved.activeTimer
            ? {
                ...saved.activeTimer,
                chatId: (saved.activeTimer as BotTimer).chatId ?? MY_CHAT_ID,
            }
            : null,
        history: saved.history,
    };

    if (state.activeTimer && !state.activeTimer.isPaused) {
        startTickLoop();
    }

    bot.start();
    console.log('Focus Timer Bot запущен!');
}

bootstrap();