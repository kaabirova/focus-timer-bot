import fs from 'fs';
import path from 'path';

export interface TaskItem {
    id: string;
    title: string;
    durationMinutes: number;
    category: 'Ежедневно' | 'Другое';
    completed: boolean;
}

export interface HistoryRecord {
    date: string;       // Формат YYYY-MM-DD
    dayOfWeek: string;  // пн, вт, ср...
    title: string;
    minutes: number;
}

export interface ActiveTimerState {
    taskId: string;
    taskTitle: string;
    totalSeconds: number;
    remainingSeconds: number;
    isPaused: boolean;
    messageId?: number;
}

export interface AppState {
    currentDate: string; // YYYY-MM-DD
    tasks: TaskItem[];
    activeTimer: ActiveTimerState | null;
    history: HistoryRecord[];
}

const STATE_FILE = path.resolve(process.cwd(), 'state.json');

export function loadState(todayDate: string): AppState {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const raw = fs.readFileSync(STATE_FILE, 'utf-8');
            const parsed = JSON.parse(raw) as Partial<AppState>;
            const history = Array.isArray(parsed.history) ? parsed.history : [];

            if (parsed.currentDate === todayDate) {
                return {
                    currentDate: todayDate,
                    tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
                    activeTimer: parsed.activeTimer ?? null,
                    history,
                };
            }

            // Новый день: список задач на день обновится из таблицы, но история сохраняется
            return {
                currentDate: todayDate,
                tasks: [],
                activeTimer: null,
                history,
            };
        }
    } catch (err) {
        console.error('Ошибка чтения state.json:', err);
    }

    return {
        currentDate: todayDate,
        tasks: [],
        activeTimer: null,
        history: [],
    };
}

export function saveState(state: AppState): void {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
    } catch (err) {
        console.error('Ошибка записи state.json:', err);
    }
}

export function addHistoryRecord(state: AppState, record: HistoryRecord): void {
    state.history.push(record);
    saveState(state);
}