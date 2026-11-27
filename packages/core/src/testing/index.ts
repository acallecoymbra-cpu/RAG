/**
 * `@qakb/core/testing`: fakes deterministas de todos los puertos, para tests de cualquier paquete.
 * No se importa desde código de producción.
 */
export { FakeEmbedder } from './fake-embedder.js';
export { InMemoryVectorStore, cosineSimilarity, lexicalTokens } from './in-memory-vector-store.js';
export {
  FakeChunker,
  FakeCiProvider,
  FakeClock,
  FakeContextualizer,
  FakeLlm,
  FakePiiMasker,
  FakeReranker,
  FakeSourceConnector,
  FakeTicketTracker,
  InMemoryKeyValueCache,
  SequentialIdGenerator,
  makeDocument,
} from './fakes.js';
