import { GoogleSpreadsheet } from 'google-spreadsheet';
import { JWT } from 'google-auth-library';
import { HistoryRecord, TaskItem } from './storage.js';

const DAY_KEYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'] as const;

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

    return 15; // По умолчанию, если время в скобках не указано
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