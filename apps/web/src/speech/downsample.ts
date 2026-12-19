/**
 * Потоковое понижение частоты до 16 кГц для записи ответа. Нужен там, где браузер не даёт
 * открыть аудиоконтекст на 16 кГц для микрофона (Firefox): захват идёт на родной частоте
 * устройства, а отсчёты усредняются по окну длиной в шаг (простой фильтр низких частот).
 * При равных частотах отсчёты проходят без изменений.
 */
export class Downsampler {
  private readonly step: number;
  private sum = 0;
  private filled = 0;

  constructor(inputRate: number, outputRate: number) {
    if (!(inputRate >= outputRate) || !(outputRate > 0)) throw new Error("SAMPLE_RATE");
    this.step = inputRate / outputRate;
  }

  /** Передать блок входных отсчётов; `emit` вызывается для каждого готового выходного. */
  push(input: ArrayLike<number>, emit: (sample: number) => void): void {
    const { step } = this;
    for (let index = 0; index < input.length; index++) {
      const value = input[index];
      const room = step - this.filled;
      if (room > 1) {
        this.sum += value;
        this.filled += 1;
        continue;
      }
      // Отсчёт делится между текущим и следующим окном пропорционально перекрытию.
      emit((this.sum + value * room) / step);
      this.sum = value * (1 - room);
      this.filled = 1 - room;
    }
  }
}
