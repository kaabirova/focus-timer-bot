export function parseDurationMinutes(title: string, fallbackMinutes = 15): number {
    const match = title.match(/(\d+(?:[.,]\d+)?)\s*(час(?:а|ов)?|мин(?:ут[аы]?)?)/i);
    if (!match) return fallbackMinutes;

    const value = parseFloat(match[1].replace(',', '.'));
    const unit = match[2].toLowerCase();

    if (unit.startsWith('час')) {
        return Math.max(1, Math.round(value * 60));
    }
    return Math.max(1, Math.round(value));
}

export function formatSeconds(totalSec: number): string {
    const safe = Math.max(0, totalSec);
    const hours = Math.floor(safe / 3600);
    const minutes = Math.floor((safe % 3600) / 60);
    const seconds = safe % 60;

    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
