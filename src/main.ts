import MongoObject from './mongo-object.ts'

export {
  appendAffectedKey,
  cleanNulls,
  escapePositionPiece,
  expandKey,
  extractOp,
  genericKeyAffectsOtherGenericKey,
  isBasicObject,
  keyToPosition,
  makeKeyGeneric,
  reportNulls
} from './util.ts'

export type { MongoObjectOptions } from './mongo-object.ts'

export { MongoObject }

export default MongoObject
