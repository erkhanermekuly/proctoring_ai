/**
 * @proctoring/client-ai — Client AI package платформы онлайн-прокторинга.
 * Логика нарушений — порт OpenProctorAI (ADR-022): face-api.js + COCO-SSD, OpenProctorMonitor.
 * Публичный API: createProctoringEngine / ProctoringEngine, runSystemCheck, BrowserGuard,
 * selectBackend, EventQueue, EvidenceRecorder/EvidenceRetryStore, модуль openproctor и чистые функции.
 */
export * from './config';
export * from './engine';
export * from './backend';
export * from './sensor-status';
export * from './browser-guard';
export * from './system-check';
export * from './detectors';
export * from './events';
export * from './evidence';
export * from './openproctor';
export { createClock, toIso, toEpochSeconds, type Clock } from './util/clock';
export { Emitter, type Handler } from './util/emitter';
export { uuid } from './util/uuid';
export { clamp, clamp01, mean, median, stddev, round } from './util/math';
