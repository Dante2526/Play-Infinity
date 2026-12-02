// AudioWorkletProcessor para captura de microfone do Assistente de Voz (Play Infinity)
// Substitui o obsoleto ScriptProcessorNode mantendo o mesmo tamanho de frame (1024 / 4096)
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = Number(options?.processorOptions?.bufferSize) || 4096;
    this.targetSize = Math.max(256, Math.min(8192, requested));
    this.buffer = new Float32Array(this.targetSize);
    this.offset = 0;
    this.active = true;
    this.port.onmessage = (event) => {
      if (event?.data?.type === 'stop') {
        this.active = false;
      }
    };
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs?.[0]?.[0];
    if (!input || input.length === 0) return true;

    let readOffset = 0;
    while (readOffset < input.length) {
      const remaining = this.targetSize - this.offset;
      const toCopy = Math.min(remaining, input.length - readOffset);
      this.buffer.set(input.subarray(readOffset, readOffset + toCopy), this.offset);
      this.offset += toCopy;
      readOffset += toCopy;

      if (this.offset >= this.targetSize) {
        const chunk = this.buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this.buffer = new Float32Array(this.targetSize);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('voice-capture-processor', VoiceCaptureProcessor);
