/**
 * @proctoring/client-ai — Client AI package платформы онлайн-прокторинга.
 * Публичный API: createProctoringEngine / ProctoringEngine, runSystemCheck, BrowserGuard,
 * selectBackend, AdaptiveFpsController, EventQueue, EvidenceRetryStore, детекторы и чистые функции.
 */
export * from './config';
export * from './engine';
export * from './backend';
export * from './fps';
export * from './frame-loop';
export * from './sensor-status';
export * from './browser-guard';
export * from './liveness';
export * from './identity';
export * from './system-check';
export * from './audio';
export * from './detectors';
export * from './vision';
export * from './objects';
export * from './events';
export * from './evidence';
export * from './risk';
export * from './workers';
export { createClock, toIso, toEpochSeconds, type Clock } from './util/clock';
export { Emitter, type Handler } from './util/emitter';
export { uuid } from './util/uuid';
export { clamp, clamp01, mean, median, stddev, round } from './util/math';
