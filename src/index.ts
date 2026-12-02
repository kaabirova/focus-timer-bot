import 'dotenv/config';
import { Bot, InlineKeyboard } from 'grammy';
import cron from 'node-cron';
import {
    buildMonthlySummaryReport,
    fetchLogHistory,
    fetchTodayTasks,
    getDatePartsInTimezone,
    getTodayDateString,
    getTodayDayKey,
    logCompletedTask,
    syncProgressSheets,
} from './sheets.js';
import {
    ActiveTimerState,
    addHistoryRecord,
    AppState,
    HistoryRecord,
    loadState,
    saveState,
    TaskItem,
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
        `Выбери задание, чтобы открыть карточку:\n\n` +
        `${list || 'Задач на сегодня нет.'}`
    );
}

function buildTaskCardKeyboard(taskId: string, timer: BotTimer | null) {
    const kb = new InlineKeyboard();

    if (timer && timer.taskId === taskId) {
        if (timer.isPaused) {
            kb.text('▶️ Продолжить', `timer:resume:${taskId}`);
        } else {
            kb.text('⏸ Пауза', `timer:pause:${taskId}`);
        }
        kb.text('⏹ Отключить таймер', `timer:stop:${taskId}`).row();
        kb.text('✅ Выполнено', `task:done:${taskId}`);
    } else {
        kb.text('▶️ Включить таймер', `timer:start:${taskId}`).row();
        kb.text('✅ Выполнено', `task:done:${taskId}`);
        kb.text('⬅️ К списку', 'back_to_list');
    }

    return kb;
}

function buildTaskCardMessage(task: TaskItem, timer: BotTimer | null) {
    const header = `🎯 **${task.title}**\nОриентир по времени: *${task.durationMinutes} мин*\n\n`;

    if (timer && timer.taskId === task.id) {
        const statusLine = timer.isPaused ? '⏸ **Таймер на паузе**' : '⏳ **Таймер идёт**';
        const safeSec = Number.isFinite(timer.remainingSeconds)
            ? Math.max(0, Math.floor(timer.remainingSeconds))
            : 0;

        return (
            header +
            `${statusLine}\n` +
            `Осталось: \`${formatSeconds(safeSec)}\``
        );
    }

    return header + `Таймер выключен. Можно включить его для фокуса или сразу отметить задачу выполненной.`;
}

// --- Управление таймером и выполнением ---

function stopInterval() {
    if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
    }
}

async function safeEditMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboard
): Promise<void> {
    try {
        await bot.api.editMessageText(chatId, messageId, text, {
            parse_mode: 'Markdown',
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
    } catch (err: unknown) {
        const errorObj = err as { description?: string; message?: string };
        const description = String(errorObj?.description ?? errorObj?.message ?? '');
        if (description.includes('message is not modified')) {
            return;
        }
        throw err;
    }
}

async function updateActiveTaskCard() {
    const t = state.activeTimer;
    if (!t || !t.messageId) return;

    const task = state.tasks.find((item) => item.id === t.taskId);
    if (!task) return;

    await safeEditMessageText(
        t.chatId,
        t.messageId,
        buildTaskCardMessage(task, t),
        buildTaskCardKeyboard(task.id, t)
    );
}

async function completeTask(taskId: string, chatId: number, cardMessageId?: number) {
    const task = state.tasks.find((item) => item.id === taskId);
    const taskTitle = task?.title ?? state.activeTimer?.taskTitle ?? 'Задача';

    if (state.activeTimer?.taskId === taskId) {
        stopInterval();
        state.activeTimer = null;
    }

    if (task) {
        task.completed = true;
    }

    const minutes = task?.durationMinutes ?? 15;
    const todayStr = getTodayDateString(TZ);
    const dayKey = getTodayDayKey(TZ);

    addHistoryRecord(state, {
        date: todayStr,
        dayOfWeek: dayKey,
        title: taskTitle,
        minutes,
    });
    saveState(state);

    await logCompletedTask(todayStr, dayKey, taskTitle, minutes);

    const completedTodayTitles = state.tasks
        .filter((item) => item.completed)
        .map((item) => item.title);
    if (!completedTodayTitles.includes(taskTitle)) {
        completedTodayTitles.push(taskTitle);
    }

    try {
        await syncProgressSheets(TZ, completedTodayTitles);
    } catch (err) {
        console.error('Не удалось обновить листы прогресса:', err);
    }

    if (cardMessageId) {
        await safeEditMessageText(
            chatId,
            cardMessageId,
            `🎉 **Задание выполнено!**\n«${taskTitle}» отмечено галочкой ✅`
        );
    }

    await bot.api.sendMessage(chatId, buildTasksMessage(), {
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
            await completeTask(t.taskId, t.chatId, t.messageId);
            return;
        }

        if (secCounter >= 20) {
            secCounter = 0;
            saveState(state);
            await updateActiveTaskCard();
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

async function sendMonthlyReport(chatId: number, monthKey?: string) {
    const report = await buildMonthlySummaryReport(TZ, monthKey);
    await bot.api.sendMessage(chatId, report, { parse_mode: 'Markdown' });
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

bot.command('month_report', async (ctx) => {
    if (ctx.chat.id !== MY_CHAT_ID) return;
    try {
        await sendMonthlyReport(ctx.chat.id);
    } catch (err) {
        console.error('Ошибка формирования отчёта за месяц:', err);
        await ctx.reply('Не удалось сформировать отчёт за месяц. Проверь таблицу и логи.');
    }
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

    // Снимаем «часики» загрузки кнопки сразу, чтобы избежать повторных кликов
    try {
        await ctx.answerCallbackQuery();
    } catch {
        // Игнорируем, если запрос уже обработан или просрочен
    }

    const data = ctx.callbackQuery.data;


    if (data === 'reload_sheet') {
        stopInterval();
        await sendTodayMenu(ctx.chat.id, true);
        await ctx.answerCallbackQuery({ text: 'Таблица обновлена!' });
        return;
    }

    if (data === 'back_to_list') {
        const msgId = ctx.callbackQuery.message?.message_id;
        if (msgId) {
            await safeEditMessageText(
                ctx.chat.id,
                msgId,
                buildTasksMessage(),
                buildTasksKeyboard()
            );
        }
        await ctx.answerCallbackQuery();
        return;
    }

    if (data.startsWith('pick:')) {
        const taskId = data.replace('pick:', '');
        const task = state.tasks.find((t) => t.id === taskId);
        if (!task) {
            await ctx.answerCallbackQuery({ text: 'Задача не найдена' });
            return;
        }

        const activeForThisTask =
            state.activeTimer && state.activeTimer.taskId === task.id ? state.activeTimer : null;

        const msg = await ctx.reply(buildTaskCardMessage(task, activeForThisTask), {
            parse_mode: 'Markdown',
            reply_markup: buildTaskCardKeyboard(task.id, activeForThisTask),
        });

        if (activeForThisTask) {
            activeForThisTask.messageId = msg.message_id;
            saveState(state);
        }

        await ctx.answerCallbackQuery();
        return;
    }

    if (data.startsWith('timer:start:')) {
        const taskId = data.replace('timer:start:', '');
        const task = state.tasks.find((t) => t.id === taskId);
        if (!task) {
            await ctx.answerCallbackQuery({ text: 'Задача не найдена' });
            return;
        }

        if (state.activeTimer && state.activeTimer.taskId !== task.id) {
            await ctx.answerCallbackQuery({
                text: `Сейчас уже запущен таймер для «${state.activeTimer.taskTitle}». Сначала отключи его.`,
                show_alert: true,
            });
            return;
        }

        const totalSeconds = task.durationMinutes * 60;
        const messageId = ctx.callbackQuery.message?.message_id ?? 0;

        state.activeTimer = {
            taskId: task.id,
            taskTitle: task.title,
            totalSeconds,
            remainingSeconds: totalSeconds,
            isPaused: false,
            chatId: ctx.chat.id,
            messageId,
        };
        saveState(state);

        if (messageId) {
            await safeEditMessageText(
                ctx.chat.id,
                messageId,
                buildTaskCardMessage(task, state.activeTimer),
                buildTaskCardKeyboard(task.id, state.activeTimer)
            );
        }

        startTickLoop();
        await ctx.answerCallbackQuery({ text: `Таймер запущен (${task.durationMinutes} мин)` });
        return;
    }

    if (data.startsWith('timer:pause:')) {
        const taskId = data.replace('timer:pause:', '');
        if (state.activeTimer && state.activeTimer.taskId === taskId) {
            state.activeTimer.isPaused = true;
            saveState(state);
            await updateActiveTaskCard();
            await ctx.answerCallbackQuery({ text: 'Пауза' });
        } else {
            await ctx.answerCallbackQuery({ text: 'Таймер не активен' });
        }
        return;
    }

    if (data.startsWith('timer:resume:')) {
        const taskId = data.replace('timer:resume:', '');
        if (state.activeTimer && state.activeTimer.taskId === taskId) {
            state.activeTimer.isPaused = false;
            saveState(state);
            await updateActiveTaskCard();
            await ctx.answerCallbackQuery({ text: 'Продолжаем!' });
        } else {
            await ctx.answerCallbackQuery({ text: 'Таймер не активен' });
        }
        return;
    }

    if (data.startsWith('timer:stop:')) {
        const taskId = data.replace('timer:stop:', '');
        const task = state.tasks.find((t) => t.id === taskId);

        if (state.activeTimer && state.activeTimer.taskId === taskId) {
            stopInterval();
            state.activeTimer = null;
            saveState(state);
        }

        const msgId = ctx.callbackQuery.message?.message_id;
        if (task && msgId) {
            await safeEditMessageText(
                ctx.chat.id,
                msgId,
                buildTaskCardMessage(task, null),
                buildTaskCardKeyboard(task.id, null)
            );
        }
        await ctx.answerCallbackQuery({ text: 'Таймер отключён' });
        return;
    }

    if (data.startsWith('task:done:')) {
        const taskId = data.replace('task:done:', '');
        const cardMessageId = ctx.callbackQuery.message?.message_id;

        await completeTask(taskId, ctx.chat.id, cardMessageId);
        await ctx.answerCallbackQuery({ text: 'Отмечено выполненным ✅' });
        return;
    }
});


bot.catch((err) => {
    const msg = String((err.error as { description?: string; message?: string })?.description ?? err.message ?? '');
    if (msg.includes('message is not modified')) {
        return;
    }
    console.error('Ошибка в работе бота:', err.error);
});
cron.schedule(
    '0 9 * * *',
    () => {
        sendTodayMenu(MY_CHAT_ID, true);
    },
    { timezone: TZ }
);

cron.schedule(
    '55 23 * * *',
    async () => {
        const parts = getDatePartsInTimezone(TZ);
        if (parts.isLastDayOfMonth) {
            try {
                await sendMonthlyReport(MY_CHAT_ID, parts.monthKey);
            } catch (err) {
                console.error('Ошибка автоматической отправки отчёта за месяц:', err);
            }
        }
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