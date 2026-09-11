/// <reference lib="webworker" />
/** Web Worker: ONNX object detector (телефон/книга/второе устройство/наушники, ТЗ §13). */
import { attachTaskToPort, type MessagePortLike } from './protocol';
import { ObjectDetectorTask } from './objects-task';

attachTaskToPort(new ObjectDetectorTask(), self as unknown as MessagePortLike);
