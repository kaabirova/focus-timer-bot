import { GoogleSpreadsheet, GoogleSpreadsheetWorksheet } from 'google-spreadsheet';
import { JWT } from 'google-auth-library';
import { HistoryRecord, TaskItem } from './storage.js';

const DAY_KEYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'] as const;
const DONE_MARK = '✅';
const NOT_DONE_MARK = '❌';
const TOTAL_COLS = 35; // A(1) + 1..31(2..32) + Статус(33) + Итого(34) + Примечание(35)

function getDoc(): GoogleSpreadsheet {
    const email = process.env.GOOGLE_CLIENT_EMAIL;
    const key = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
    const sheetId = process.env.SPREADSHEET_ID;

    if (!email || !key || !sheetId) {
        throw new Error('Не заполнены GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY или SPREADSHEET_ID в .env');
    }

    const auth = new JWT({
        email,
        key,
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    return new GoogleSpreadsheet(sheetId, auth);
}

function escapeMarkdown(text: string): string {
    return text.replace(/([_*`\[])/g, '\\$1');
}

export function getTodayDayKey(timezone: string): string {
    const now = new Date();
    const weekday = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
    }).format(now);

    const map: Record<string, string> = {
        Sun: 'вс',
        Mon: 'пн',
        Tue: 'вт',
        Wed: 'ср',
        Thu: 'чт',
        Fri: 'пт',
        Sat: 'сб',
    };

    return map[weekday] || DAY_KEYS[now.getDay()];
}

export function getTodayDateString(timezone: string): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date()); // YYYY-MM-DD
}

export function getDatePartsInTimezone(timezone: string, date: Date = new Date()): {
    year: number;
    month: number;
    day: number;
    monthKey: string;
    isLastDayOfMonth: boolean;
} {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);

    const year = Number(parts.find((p) => p.type === 'year')?.value ?? '1970');
    const month = Number(parts.find((p) => p.type === 'month')?.value ?? '01');
    const day = Number(parts.find((p) => p.type === 'day')?.value ?? '01');

    const monthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;

    // Проверяем завтрашний день в том же часовом поясе
    const tomorrow = new Date(date.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        day: '2-digit',
    }).formatToParts(tomorrow);
    const tomorrowDay = Number(tomorrowParts.find((p) => p.type === 'day')?.value ?? '01');

    return {
        year,
        month,
        day,
        monthKey,
        isLastDayOfMonth: tomorrowDay === 1,
    };
}

function parseDurationMinutes(title: string): number {
    const hourMatch = title.match(/\(([\d.,]+)\s*(?:час|часа|часов|ч)\)/i);
    if (hourMatch) {
        const hours = parseFloat(hourMatch[1].replace(',', '.'));
        if (!Number.isNaN(hours) && hours > 0) {
            return Math.round(hours * 60);
        }
    }

    const minMatch = title.match(/\((\d+)\s*(?:минут|минуты|минута|мин)\)/i);
    if (minMatch) {
        const mins = parseInt(minMatch[1], 10);
        if (!Number.isNaN(mins) && mins > 0) {
            return mins;
        }
    }

    return 15;
}

export async function fetchTodayTasks(timezone: string): Promise<TaskItem[]> {
    const doc = getDoc();
    await doc.loadInfo();

    const dayKey = getTodayDayKey(timezone);
    const categories: Array<'Ежедневно' | 'Другое'> = ['Ежедневно', 'Другое'];
    const result: TaskItem[] = [];

    for (const category of categories) {
        const sheet = doc.sheetsByTitle[category];
        if (!sheet) {
            console.warn(`Лист "${category}" не найден в таблице`);
            continue;
        }

        const rows = await sheet.getRows();
        rows.forEach((row, idx) => {
            const title = (row.get(category) || '').toString().trim();
            const flag = (row.get(dayKey) || '').toString().trim().toLowerCase();

            if (title && flag === 'да') {
                result.push({
                    id: `${category === 'Ежедневно' ? 'd' : 'o'}_${idx}`,
                    title,
                    durationMinutes: parseDurationMinutes(title),
                    category,
                    completed: false,
                });
            }
        });
    }

    return result;
}

export async function logCompletedTask(
    dateStr: string,
    dayOfWeek: string,
    taskTitle: string,
    minutes: number
): Promise<void> {
    const doc = getDoc();
    await doc.loadInfo();

    const logSheet = doc.sheetsByTitle['Лог'];
    if (!logSheet) {
        throw new Error('Лист "Лог" не найден в таблице');
    }

    await logSheet.addRow({
        Дата: dateStr,
        'День недели': dayOfWeek,
        Задача: taskTitle,
        Статус: '1',
        Минуты: String(minutes),
    });
}

export async function fetchLogHistory(): Promise<HistoryRecord[]> {
    const doc = getDoc();
    await doc.loadInfo();

    const logSheet = doc.sheetsByTitle['Лог'];
    if (!logSheet) return [];

    const rows = await logSheet.getRows();
    const records: HistoryRecord[] = [];

    for (const row of rows) {
        const date = (row.get('Дата') || '').toString().trim();
        const dayOfWeek = (row.get('День недели') || '').toString().trim();
        const title = (row.get('Задача') || '').toString().trim();
        const minutesRaw = (row.get('Минуты') || '').toString().trim();
        const minutes = minutesRaw
            ? parseInt(minutesRaw, 10) || parseDurationMinutes(title)
            : parseDurationMinutes(title);

        if (date && title) {
            records.push({ date, dayOfWeek, title, minutes });
        }
    }

    return records;
}

function getProgressSheetTitle(category: 'Ежедневно' | 'Другое'): string {
    return category === 'Ежедневно' ? 'Прогресс(ежедневно)' : 'Прогресс(другое)';
}

function padRowToWidth(row: string[], width: number): string[] {
    const copy = row.slice(0, width);
    while (copy.length < width) {
        copy.push('');
    }
    return copy;
}

async function ensureProgressGridLayout(
    sheet: GoogleSpreadsheetWorksheet,
    sourceSheet: GoogleSpreadsheetWorksheet | undefined,
    category: 'Ежедневно' | 'Другое',
    activeMonthKey: string,
    completedTodayTitles: Set<string>,
    dayOfMonth: number
): Promise<void> {
    if (sheet.rowCount < 50 || sheet.columnCount < TOTAL_COLS) {
        await sheet.resize({
            rowCount: Math.max(sheet.rowCount, 100),
            columnCount: Math.max(sheet.columnCount, TOTAL_COLS),
        });
    }

    await sheet.loadCells({
        startRowIndex: 0,
        endRowIndex: Math.min(sheet.rowCount, 100),
        startColumnIndex: 0,
        endColumnIndex: TOTAL_COLS,
    });

    const currentRows: Array<{
        title: string;
        days: string[];
        note: string;
    }> = [];

    // Читаем существующие строки (начиная со 2-й строки, индекс 1)
    for (let r = 1; r < sheet.rowCount; r++) {
        const titleVal = String(sheet.getCell(r, 0).value ?? '').trim();
        const noteVal = String(sheet.getCell(r, 34).value ?? ''); // AI = col 34
        const days: string[] = [];
        let hasAnyDayMark = false;

        for (let d = 1; d <= 31; d++) {
            const v = String(sheet.getCell(r, d).value ?? '').trim(); // B(1)..AF(31)
            if (v === DONE_MARK || v === NOT_DONE_MARK) {
                hasAnyDayMark = true;
            }
            days.push(v);
        }

        if (titleVal || noteVal || hasAnyDayMark) {
            currentRows.push({
                title: titleVal,
                days,
                note: noteVal,
            });
        }
    }

    // Собираем все задачи из исходного листа ("Ежедневно" / "Другое")
    const catalogTitles: string[] = [];
    if (sourceSheet) {
        const srcRows = await sourceSheet.getRows();
        for (const row of srcRows) {
            const t = (row.get(category) || '').toString().trim();
            if (t && !catalogTitles.includes(t)) {
                catalogTitles.push(t);
            }
        }
    }

    // Добавляем задачи, которые уже есть в листе прогресса, если их нет в каталоге
    for (const item of currentRows) {
        if (item.title && !catalogTitles.includes(item.title)) {
            catalogTitles.push(item.title);
        }
    }

    // Определяем, нужно ли сбросить сетку дней (например, новый месяц)
    const logHistory = await fetchLogHistory();
    const hasMonthActivity = logHistory.some((rec) => rec.date.startsWith(activeMonthKey));
    const existingMarksInSheet = currentRows.some((item) =>
        item.days.some((cell) => cell === DONE_MARK)
    );
    const shouldResetMonthGrid = !hasMonthActivity && existingMarksInSheet;

    // Заполняем строку заголовков (строка 1 -> индекс 0)
    sheet.getCell(0, 0).value = 'Задание'; // A1
    for (let d = 1; d <= 31; d++) {
        sheet.getCell(0, d).value = d; // B1..AF1
    }
    sheet.getCell(0, 32).value = 'Статус'; // AG1
    sheet.getCell(0, 33).value = 'Итого'; // AH1
    sheet.getCell(0, 34).value = 'Примечание'; // AI1

    // Map существующих строк по названию задачи
    const existingByTitle = new Map<string, { days: string[]; note: string }>();
    for (const item of currentRows) {
        if (item.title) {
            const days = shouldResetMonthGrid ? Array(31).fill('') : padRowToWidth(item.days, 31);
            existingByTitle.set(item.title, {
                days,
                note: item.note,
            });
        }
    }

    // Обновляем строки задач
    for (let i = 0; i < catalogTitles.length; i++) {
        const title = catalogTitles[i];
        const rowIndex = i + 1;
        const savedRow = existingByTitle.get(title) ?? {
            days: Array(31).fill(''),
            note: '',
        };

        const isDoneToday = completedTodayTitles.has(title);
        if (isDoneToday && dayOfMonth >= 1 && dayOfMonth <= 31) {
            savedRow.days[dayOfMonth - 1] = DONE_MARK;
        }

        const totalDone = savedRow.days.filter((mark) => mark === DONE_MARK).length;

        sheet.getCell(rowIndex, 0).value = title; // A
        for (let d = 1; d <= 31; d++) {
            sheet.getCell(rowIndex, d).value = savedRow.days[d - 1] || ''; // B..AF
        }
        sheet.getCell(rowIndex, 32).value = isDoneToday ? DONE_MARK : NOT_DONE_MARK; // AG: Статус
        sheet.getCell(rowIndex, 33).value = totalDone; // AH: Итого
        sheet.getCell(rowIndex, 34).value = savedRow.note; // AI: Примечание (сохраняем ручной ввод)
    }

    // Очищаем «хвост», если строк стало меньше
    for (let r = catalogTitles.length + 1; r < sheet.rowCount; r++) {
        for (let c = 0; c < TOTAL_COLS; c++) {
            if (sheet.getCell(r, c).value !== null) {
                sheet.getCell(r, c).value = '';
            }
        }
    }

    await sheet.saveUpdatedCells();
}

export async function syncProgressSheets(
    timezone: string,
    completedTodayTitles: string[]
): Promise<void> {
    const doc = getDoc();
    await doc.loadInfo();

    const { monthKey, day } = getDatePartsInTimezone(timezone);
    const doneSet = new Set(completedTodayTitles.map((t) => t.trim()).filter(Boolean));

    const categories: Array<'Ежедневно' | 'Другое'> = ['Ежедневно', 'Другое'];
    for (const category of categories) {
        const progressTitle = getProgressSheetTitle(category);
        const progressSheet = doc.sheetsByTitle[progressTitle];
        if (!progressSheet) {
            console.warn(`Лист "${progressTitle}" не найден в таблице`);
            continue;
        }

        const sourceSheet = doc.sheetsByTitle[category];
        await ensureProgressGridLayout(
            progressSheet,
            sourceSheet,
            category,
            monthKey,
            doneSet,
            day
        );
    }
}

export async function buildMonthlySummaryReport(
    timezone: string,
    targetMonthKey?: string
): Promise<string> {
    const doc = getDoc();
    await doc.loadInfo();

    const currentParts = getDatePartsInTimezone(timezone);
    const monthKey = targetMonthKey || currentParts.monthKey;

    const history = await fetchLogHistory();
    const monthRecords = history.filter((r) => r.date.startsWith(monthKey));

    const totalTasksDone = monthRecords.length;
    const totalMinutes = monthRecords.reduce((sum, r) => sum + r.minutes, 0);

    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    const formattedDuration =
        hours === 0 ? `${mins} мин` : mins === 0 ? `${hours} ч` : `${hours} ч ${mins} мин`;

    // Топ задач по количеству выполнений за месяц
    const taskStats = new Map<string, { count: number; minutes: number }>();
    for (const rec of monthRecords) {
        const prev = taskStats.get(rec.title) ?? { count: 0, minutes: 0 };
        prev.count += 1;
        prev.minutes += rec.minutes;
        taskStats.set(rec.title, prev);
    }

    const topTasks = [...taskStats.entries()]
        .sort((a, b) => b[1].count - a[1].count || b[1].minutes - a[1].minutes)
        .slice(0, 5);

    // Сводка по листам прогресса
    const progressLines: string[] = [];
    for (const category of ['Ежедневно', 'Другое'] as const) {
        const sheetName = getProgressSheetTitle(category);
        const sheet = doc.sheetsByTitle[sheetName];
        if (!sheet) continue;

        const maxRows = Math.min(sheet.rowCount, 100);
        await sheet.loadCells({
            startRowIndex: 1,
            endRowIndex: maxRows,
            startColumnIndex: 0,
            endColumnIndex: 34,
        });

        let tasksWithMarks = 0;
        let totalMarks = 0;

        for (let r = 1; r < maxRows; r++) {
            const title = String(sheet.getCell(r, 0).value ?? '').trim();
            if (!title) continue;

            let rowMarks = 0;
            for (let d = 1; d <= 31; d++) {
                if (String(sheet.getCell(r, d).value ?? '').trim() === DONE_MARK) {
                    rowMarks += 1;
                }
            }
            if (rowMarks > 0) {
                tasksWithMarks += 1;
                totalMarks += rowMarks;
            }
        }

        progressLines.push(
            `• **${escapeMarkdown(sheetName)}:** отметок за месяц — *${totalMarks}* (активных задач: ${tasksWithMarks})`
        );
    }

    let report =
        `🗓 **Итоги месяца (${escapeMarkdown(monthKey)})**\n\n` +
        `• Выполнено задач (по листу «Лог»): *${totalTasksDone}*\n` +
        `• Суммарное время фокуса: *${escapeMarkdown(formattedDuration)}*\n`;

    if (progressLines.length > 0) {
        report += `\n📈 **По сетке прогресса:**\n${progressLines.join('\n')}\n`;
    }

    if (topTasks.length > 0) {
        report += `\n🏆 **Самые частые задачи месяца:**\n`;
        topTasks.forEach(([title, stat], idx) => {
            report += `${idx + 1}. ${escapeMarkdown(title)} — *${stat.count} раз* (${stat.minutes} мин)\n`;
        });
    } else {
        report += `\nЗа этот месяц в листе «Лог» пока нет записей.`;
    }

    return report;
}