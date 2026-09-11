/// <reference lib="webworker" />
/** Web Worker: MediaPipe FaceLandmarker (ТЗ §13). Создаётся через WorkerPool. */
import { attachTaskToPort, type MessagePortLike } from './protocol';
import { FaceLandmarkerTask } from './vision-task';

attachTaskToPort(new FaceLandmarkerTask(), self as unknown as MessagePortLike);
