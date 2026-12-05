/** Заглушка модуля obsidian для unit-тестов адаптеров: в тестах нужны только сигнатуры. */
export const requestUrl = async (): Promise<never> => { throw new Error('requestUrl недоступен в тестах'); };
export const Platform = { isMobile: false, isAndroidApp: false, isLinux: false, isDesktop: true };
export class Notice { constructor(_msg?: string) { /* noop */ } }
