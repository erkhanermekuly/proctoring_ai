/// <reference lib="webworker" />
/** Web Worker: face embedder для face verification / identity drift (ТЗ §12, §13). */
import { attachTaskToPort, type MessagePortLike } from './protocol';
import { FaceEmbedderTask } from './embedder-task';

attachTaskToPort(new FaceEmbedderTask(), self as unknown as MessagePortLike);
