import {
  appendAffectedKey,
  cleanNulls,
  each,
  escapePositionPiece,
  expandKey,
  extractOp,
  genericKeyAffectsOtherGenericKey,
  isBasicObject,
  isEmpty,
  isObject,
  isUnsafeKeyPiece,
  keyToPosition,
  makeKeyGeneric,
  normalizePosition,
  reportNulls,
  splitPosition
} from './util.ts'

const REMOVED_MARKER = '______MONGO_OBJECT_REMOVED______'

export type MongoDoc = Record<string, unknown>

export interface MongoObjectOptions {
  /**
   * Pass `false` if the object is a normal document rather than a MongoDB modifier.
   * Keys that start with `$` are then treated as ordinary keys, and `operator` is
   * always `null`. Otherwise top-level keys that start with `$` are assumed to be
   * operators.
   */
  isModifier?: boolean
}

export interface GetFlatObjectOptions {
  /**
   * Pass `true` to keep entire arrays
   */
  keepArrays?: boolean
}

interface DocToModifierOptions {
  /**
   * Pass `true` to $set entire arrays. Otherwise the modifier will $set individual array items.
   */
  keepArrays?: boolean
  /**
   * Pass `true` to keep empty strings in the $set. Otherwise $unset them.
   */
  keepEmptyStrings?: boolean
}

interface PositionInfo {
  key: string
  operator: string | null
  position: string
}

export interface KeyInfo {
  operator: string | null
  value: any
}

interface MongoUpdateDoc {
  $each?: Record<string, any>
  $set?: Record<string, any>
  $unset?: Record<string, any>
}

// Remove marked items in place, so that every reference to the array sees the
// change, and without dropping any empty slots.
function compactMarkedArray(array: any[]): void {
  let writeIndex = array.indexOf(REMOVED_MARKER)
  if (writeIndex === -1) return

  for (let readIndex = writeIndex + 1; readIndex < array.length; readIndex++) {
    if (array[readIndex] === REMOVED_MARKER) continue
    if (Object.hasOwn(array, readIndex)) {
      array[writeIndex] = array[readIndex]
    } else {
      delete array[writeIndex]
    }
    writeIndex++
  }
  array.length = writeIndex
}

// Traverse and pull out removed array items at this point. Blackbox values are
// included, and they may contain themselves, so visit everything only once.
function removeMarkedArrayItems(obj: any, seen = new Set<unknown>()): void {
  if (seen.has(obj)) return
  seen.add(obj)

  if (Array.isArray(obj)) compactMarkedArray(obj)

  each(obj, (val): undefined => {
    // If we can go no further, then quit
    if (isBasicObject(val) || Array.isArray(val)) removeMarkedArrayItems(val, seen)
  })
}

export default class MongoObject {
  private _affectedKeys: Record<string, string | null | undefined> = Object.create(null)

  private readonly _affectedPositions = new Map<string, string>()

  private readonly _arrayItemPositions = new Set<string>()

  private readonly _blackboxKeys: string[] = []

  private _genericAffectedKeys: Record<string, string | null> = Object.create(null)

  private readonly _isModifier: boolean

  private readonly _obj: MongoDoc

  // Objects and arrays that we know have something in them. Checking is slow for a large object, and
  // removing anything rebuilds the indexes, which resets this.
  private _notEmpty = new WeakSet<object>()

  private readonly _objectPositions = new Set<string>()

  private readonly _parentPositions = new Set<string>()

  private _positionsByGenericKey: Record<string, PositionInfo[]> = Object.create(null)

  private readonly _positionsInsideArrays = new Set<string>()

  private _positionsThatCreateGenericKey: Record<string, PositionInfo[]> = Object.create(null)

  /*
   * @constructor
   * @param obj
   * @param blackboxKeys A list of the names of keys that shouldn't be traversed
   * @param [options]
   * @param [options.isModifier=true] Pass `false` to treat keys that start with `$` as
   *   ordinary keys rather than as MongoDB operators
   * @returns {undefined}
   *
   * Creates a new MongoObject instance. The object passed as the first argument
   * will be modified in place by calls to instance methods. Also, immediately
   * upon creation of the instance, the object will have any `undefined` keys
   * removed recursively.
   */
  constructor(
    obj: MongoDoc,
    blackboxKeys: string[] = [],
    { isModifier = true }: MongoObjectOptions = {}
  ) {
    this._obj = obj
    this._blackboxKeys = blackboxKeys
    this._isModifier = isModifier
    this._reParseObj()
  }

  _reParseObj(): void {
    const blackboxKeys = new Set(this._blackboxKeys)

    this._affectedKeys = Object.create(null)
    this._affectedPositions.clear()
    this._genericAffectedKeys = Object.create(null)
    this._positionsByGenericKey = Object.create(null)
    this._positionsThatCreateGenericKey = Object.create(null)
    this._parentPositions.clear()
    this._positionsInsideArrays.clear()
    this._objectPositions.clear()
    this._notEmpty = new WeakSet()
    this._arrayItemPositions.clear()

    function parseObj(
      self: MongoObject,
      val: unknown,
      currentPosition?: string,
      affectedKey?: string | null,
      operator?: string,
      adjusted?: boolean,
      isWithinArray?: boolean
    ): void {
      // Adjust for first-level modifier operators
      if (self._isModifier && operator == null && affectedKey?.substring(0, 1) === '$') {
        operator = affectedKey
        affectedKey = null
      }

      let affectedKeyIsBlackBox = false
      let stop = false
      if (affectedKey != null) {
        // Adjust for $push and $addToSet and $pull and $pop
        if (adjusted !== true) {
          if (operator === '$push' || operator === '$addToSet' || operator === '$pop') {
            // Adjust for $each
            // We can simply jump forward and pretend like the $each array
            // is the array for the field. This has the added benefit of
            // skipping past any $slice, which we also don't care about.
            if (isBasicObject(val) && '$each' in (val as MongoUpdateDoc)) {
              val = (val as MongoUpdateDoc).$each
              currentPosition = `${currentPosition}[$each]`
            } else {
              affectedKey = `${affectedKey}.0`
            }

            adjusted = true
          } else if (operator === '$pull') {
            affectedKey = `${affectedKey}.0`
            if (isBasicObject(val)) {
              stop = true
            }

            adjusted = true
          }
        }

        // Make generic key
        const affectedKeyGeneric = makeKeyGeneric(affectedKey)
        if (affectedKeyGeneric === null)
          throw new Error(`Failed to get generic key for key "${affectedKey}"`)

        // Determine whether affected key should be treated as a black box
        affectedKeyIsBlackBox = affectedKeyGeneric !== null && blackboxKeys.has(affectedKeyGeneric)

        // Mark that this position affects this generic and non-generic key
        if (currentPosition != null) {
          self._affectedKeys[currentPosition] = affectedKey
          self._genericAffectedKeys[currentPosition] = affectedKeyGeneric

          self._addPositionInfo(affectedKeyGeneric, {
            key: affectedKey,
            operator: operator ?? null,
            position: currentPosition
          })

          // If we're within an array, mark this position so we can omit it from flat docs
          if (isWithinArray === true) self._positionsInsideArrays.add(currentPosition)
        }
      }

      if (stop) return

      // Loop through arrays
      if (Array.isArray(val) && val.length > 0) {
        if (currentPosition != null) {
          // Mark positions with arrays that should be ignored when we want endpoints only
          self._parentPositions.add(currentPosition)
        }

        // Loop
        val.forEach((v, i) => {
          if (currentPosition != null) self._arrayItemPositions.add(`${currentPosition}[${i}]`)
          parseObj(
            self,
            v,
            currentPosition != null ? `${currentPosition}[${i}]` : String(i),
            `${affectedKey}.${i}`,
            operator,
            adjusted,
            true
          )
        })
      } else if ((isBasicObject(val) && !affectedKeyIsBlackBox) || currentPosition == null) {
        // Loop through object keys, only for basic objects,
        // but always for the passed-in object, even if it
        // is a custom object.

        if (currentPosition != null && !isEmpty(val)) {
          // Mark positions with objects that should be ignored when we want endpoints only
          self._parentPositions.add(currentPosition)

          // Mark positions with objects that should be left out of flat docs.
          self._objectPositions.add(currentPosition)
        }

        // Loop
        Object.keys(val as Record<string, any>).forEach((k) => {
          const v = (val as Record<string, any>)[k]

          if (v === undefined) {
            delete (val as Record<string, any>)[k]
          } else if (!self._isModifier || k !== '$slice') {
            parseObj(
              self,
              v,
              currentPosition != null
                ? `${currentPosition}[${escapePositionPiece(k)}]`
                : escapePositionPiece(k),
              self._appendAffectedKey(affectedKey, k),
              operator,
              adjusted,
              isWithinArray
            )
          }
        })
      }
    }

    parseObj(this, this._obj)

    // Preserve the original property enumeration order, including integer keys,
    // and the first position when multiple operators affect the same key.
    Object.keys(this._affectedKeys).forEach((position) => {
      const key = this._affectedKeys[position]
      if (key != null && !this._affectedPositions.has(key)) {
        this._affectedPositions.set(key, position)
      }
    })
  }

  private _appendAffectedKey(
    affectedKey: string | null | undefined,
    key: string
  ): string | null | undefined {
    // `$each` is only special within a modifier
    if (!this._isModifier && key === '$each') {
      return affectedKey != null && affectedKey.length > 0 ? `${affectedKey}.${key}` : key
    }
    return appendAffectedKey(affectedKey, key)
  }

  private _extractOp(position: string): string | null {
    return this._isModifier ? extractOp(position) : null
  }

  /**
   * @param func
   * @param [options]
   * @param [options.endPointsOnly=true] - Only call function for endpoints and not for nodes that contain other nodes
   * @returns
   *
   * Runs a function for each endpoint node in the object tree, including all items in every array.
   * The function arguments are
   * (1) the value at this node
   * (2) a string representing the node position
   * (3) the representation of what would be changed in mongo, using mongo dot notation
   * (4) the generic equivalent of argument 3, with '$' instead of numeric pieces
   */
  forEachNode(func: () => void, { endPointsOnly = true } = {}): void {
    if (typeof func !== 'function') throw new Error('filter requires a loop function')

    const updatedValues: Record<string, any> = Object.create(null)
    Object.keys(this._affectedKeys).forEach((position) => {
      if (endPointsOnly && this._parentPositions.has(position)) return // Only endpoints
      func.call({
        value: this.getValueForPosition(position),
        isArrayItem: this._arrayItemPositions.has(position),
        operator: this._extractOp(position),
        position,
        key: this._affectedKeys[position],
        genericKey: this._genericAffectedKeys[position],
        updateValue: (newVal: any) => {
          updatedValues[position] = newVal
        },
        remove: () => {
          updatedValues[position] = undefined
        }
      })
    })

    // Callbacks above retain synchronous indexes. Only the queued writes below
    // are batched; their positions and values no longer depend on those indexes.
    let needsReparse = false
    let completed = false
    try {
      Object.keys(updatedValues).forEach((position) => {
        if (this._setValueForPosition(position, updatedValues[position])) needsReparse = true
      })
      completed = true
    } finally {
      // A throwing write may have changed an ancestor before failing.
      if (needsReparse || !completed) this._reParseObj()
    }
  }

  getValueForPosition(position: string): any {
    const subkeys = splitPosition(normalizePosition(position))
    let current: any = this._obj
    const ln = subkeys.length
    for (let i = 0; i < ln; i++) {
      const subkey = subkeys[i]
      if (!Object.hasOwn(current, subkey)) return
      current = current[subkey]
      if (!Array.isArray(current) && !isBasicObject(current) && i < ln - 1) return
    }

    if (current === REMOVED_MARKER) return
    return current
  }

  /**
   * @param position
   * @param value
   */
  setValueForPosition(position: string, value: any): void {
    if (this._setValueForPosition(normalizePosition(position), value)) this._reParseObj()
  }

  /** Apply a write and report whether indexes need rebuilding. */
  private _setValueForPosition(position: string, value: any): boolean {
    const subkeys = splitPosition(position)
    // Validate the entire path before creating or changing any properties.
    if (subkeys.some(isUnsafeKeyPiece)) return false
    let current: any = this._obj
    const ln = subkeys.length

    let createdObjectsOrArrays = false
    let filledEmptyObject = false
    let replacedObjectOrArray = false
    const isNewPosition = !Object.hasOwn(this._affectedKeys, position)
    const previousAffectedKey = this._affectedKeys[position]
    let affectedKey: string | null | undefined = ''

    for (let i = 0; i < ln; i++) {
      const subkey = subkeys[i]

      // We don't store modifiers
      if (subkey.length > 0 && (!this._isModifier || subkey.substring(0, 1) !== '$')) {
        affectedKey = this._appendAffectedKey(affectedKey, subkey)
      }

      // If we've reached the key in the object tree that needs setting or
      // deleting, do it.
      if (i === ln - 1) {
        const previousValue = Object.hasOwn(current, subkey) ? current[subkey] : undefined
        replacedObjectOrArray = Array.isArray(previousValue) || isBasicObject(previousValue)
        // If value is undefined, delete the property
        if (value === undefined) {
          if (Array.isArray(current)) {
            // We can't just delete it because indexes in the position strings will be off
            // We will mark it uniquely and then parse this elsewhere
            current[Number(subkey)] = REMOVED_MARKER
          } else {
            delete current[subkey]
          }
        } else {
          current[subkey] = value
        }

        this._affectedKeys[position] = affectedKey
      } else {
        // Otherwise attempt to keep moving deeper into the object.
        // If we're setting (as opposed to deleting) a key and we hit a place
        // in the ancestor chain where the keys are not yet created, create them.
        if (
          (!Object.hasOwn(current, subkey) || current[subkey] === undefined) &&
          value !== undefined
        ) {
          // See if the next piece is a number
          const nextPiece = subkeys[i + 1]
          current[subkey] = Number.isNaN(parseInt(nextPiece, 10)) ? {} : []
          createdObjectsOrArrays = true
        } else if (Object.hasOwn(current, subkey) && !this._notEmpty.has(current[subkey])) {
          if (isEmpty(current[subkey])) {
            // Empty containers were endpoints until this mutation.
            filledEmptyObject = true
          } else if (typeof current[subkey] === 'object') {
            this._notEmpty.add(current[subkey])
          }
        }

        // Move deeper into the object
        if (!Object.hasOwn(current, subkey)) return createdObjectsOrArrays || filledEmptyObject
        current = current[subkey]

        // If we can go no further, then quit
        if (!Array.isArray(current) && !isBasicObject(current) && i < ln - 1)
          return createdObjectsOrArrays || filledEmptyObject
      }
    }

    // Rebuilding the indexes is slow for large objects, so avoid it when adding a simple value
    if (
      isNewPosition &&
      !createdObjectsOrArrays &&
      !replacedObjectOrArray &&
      value !== undefined &&
      !Array.isArray(value) &&
      !isBasicObject(value) &&
      isBasicObject(current) &&
      this._addPositionToIndexes(position)
    ) {
      return false
    }

    // Structural changes require refreshing all indexes and endpoint metadata.
    return (
      createdObjectsOrArrays ||
      filledEmptyObject ||
      replacedObjectOrArray ||
      isNewPosition ||
      previousAffectedKey !== affectedKey ||
      value === undefined ||
      Array.isArray(value) ||
      isBasicObject(value)
    )
  }

  /**
   * Adds a new position to the indexes without rebuilding them. The value must not be an object or
   * array, and it must be in an object that already existed.
   *
   * @returns False if the indexes need rebuilding instead
   */
  private _addPositionToIndexes(position: string): boolean {
    const operator = this._extractOp(position)
    if (operator !== null && !['$set', '$setOnInsert', '$push', '$addToSet'].includes(operator)) {
      return false
    }

    const lastBrace = position.lastIndexOf('[')
    const [name] = splitPosition(position.slice(lastBrace + 1))
    // These may have a special meaning
    if (name.startsWith('$')) return false

    let key = name
    const parentPosition = lastBrace === -1 ? null : position.slice(0, lastBrace)
    const isTopLevel =
      parentPosition === null || parentPosition === '$set' || parentPosition === '$setOnInsert'
    if (!isTopLevel) {
      const parentKey = this._affectedKeys[parentPosition]
      const parentGenericKey = this._genericAffectedKeys[parentPosition]
      if (
        parentKey == null ||
        parentGenericKey == null ||
        this._blackboxKeys.includes(parentGenericKey)
      ) {
        return false
      }
      key = `${parentKey}.${name}`
    }

    // Which position is first depends on the order of everything in the object
    const genericKey = makeKeyGeneric(key)
    if (genericKey === null || this._affectedPositions.has(key)) return false

    this._affectedKeys[position] = key
    this._affectedPositions.set(key, position)
    this._genericAffectedKeys[position] = genericKey
    this._addPositionInfo(genericKey, { key, operator, position })

    if (parentPosition !== null) {
      this._parentPositions.add(parentPosition)
      this._objectPositions.add(parentPosition)
      if (this._positionsInsideArrays.has(parentPosition)) {
        this._positionsInsideArrays.add(position)
      }
    }
    return true
  }

  private _addPositionInfo(genericKey: string, positionInfo: PositionInfo): void {
    this._positionsByGenericKey[genericKey] ??= []
    this._positionsByGenericKey[genericKey].push(positionInfo)

    // Operators other than $unset will cause ancestor object keys to
    // be auto-created.
    if (positionInfo.operator !== null && positionInfo.operator !== '$unset') {
      for (const objGenericKey of MongoObject.objectsThatGenericKeyWillCreate(genericKey)) {
        this._positionsThatCreateGenericKey[objGenericKey] ??= []
        this._positionsThatCreateGenericKey[objGenericKey].push(positionInfo)
      }
    }
  }

  removeValueForPosition(position: string): void {
    this.setValueForPosition(position, undefined)
  }

  getKeyForPosition(position: string): string | null | undefined {
    return this._affectedKeys[normalizePosition(position)]
  }

  getGenericKeyForPosition(position: string): string | null | undefined {
    return this._genericAffectedKeys[normalizePosition(position)]
  }

  /**
   * @param key Non-generic key
   * @returns The value and operator of the requested non-generic key.
   *   Example: {value: 1, operator: "$pull"}
   */
  getInfoForKey(key: string): KeyInfo | undefined {
    // Get the info
    const position = this.getPositionForKey(key)
    if (position !== undefined) {
      return {
        value: this.getValueForPosition(position),
        operator: this._extractOp(position)
      }
    }

    // If we haven't returned yet, check to see if there is an array value
    // corresponding to this key
    // We find the first item within the array, strip the last piece off the
    // position string, and then return whatever is at that new position in
    // the original object.
    const positions = this.getPositionsForGenericKey(`${key}.$`)
    for (let index = 0; index < positions.length; index++) {
      const pos = positions[index]
      let value = this.getValueForPosition(pos)
      if (value === undefined) {
        const parentPosition = pos.slice(0, pos.lastIndexOf('['))
        value = this.getValueForPosition(parentPosition)
      }

      if (value !== undefined) {
        return {
          value,
          operator: this._extractOp(pos)
        }
      }
    }
  }

  /**
   * @method MongoObject.getPositionForKey
   * @param {String} key - Non-generic key
   * @returns The position string for the place in the object that
   *   affects the requested non-generic key.
   *   Example: 'foo[bar][0]'
   */
  getPositionForKey(key: string): string | undefined {
    return this._affectedPositions.get(key)
  }

  /**
   * @param genericKey Generic key
   * @returns An array of position strings for the places in the object that
   *   affect the requested generic key.
   *   Example: ['foo[bar][0]']
   */
  getPositionsForGenericKey(genericKey: string): string[] {
    return this._getPositionsInfoForGenericKey(genericKey).map((info) => info.position)
  }

  /**
   * @param genericKey Generic key
   * @returns An array of position info for the places in the object that
   *   affect the requested generic key.
   */
  getPositionsInfoForGenericKey(genericKey: string): PositionInfo[] {
    return this._getPositionsInfoForGenericKey(genericKey).map((info) => ({
      value: this.getValueForPosition(info.position),
      ...info
    }))
  }

  private _getPositionsInfoForGenericKey(genericKey: string): PositionInfo[] {
    const positions = this._positionsByGenericKey[genericKey]
    if (positions != null && positions.length > 0) return positions
    return this._positionsByGenericKey[`${genericKey}.$`] ?? []
  }

  getPositionsThatCreateGenericKey(genericKey: string): PositionInfo[] {
    return this._positionsThatCreateGenericKey[genericKey] ?? []
  }

  /**
   * @deprecated Use getInfoForKey
   * @param {String} key - Non-generic key
   * @returns The value of the requested non-generic key
   */
  getValueForKey(key: string): any {
    const position = this.getPositionForKey(key)
    if (position != null) return this.getValueForPosition(position)
  }

  /**
   * Adds `key` with value `val` under operator `op` to the source object.
   *
   * @param key Key to set
   * @param val Value to give this key
   * @param op Operator under which to set it, or `null` for a non-modifier object
   * @returns
   */
  addKey(key: string, val: any, op: string | null): void {
    const position = op != null ? `${op}[${escapePositionPiece(key)}]` : keyToPosition(key)
    this.setValueForPosition(position, val)
  }

  /**
   * Removes anything that affects any of the generic keys in the list
   */
  removeGenericKeys(keys: string[]): void {
    const keysToRemove = new Set(keys)
    Object.getOwnPropertyNames(this._genericAffectedKeys).forEach((position) => {
      const genericKey = this._genericAffectedKeys[position]
      if (genericKey !== null && keysToRemove.has(genericKey)) {
        this.removeValueForPosition(position)
      }
    })
  }

  /**
   * Removes anything that affects the requested generic key
   */
  removeGenericKey(key: string): void {
    Object.getOwnPropertyNames(this._genericAffectedKeys).forEach((position) => {
      if (this._genericAffectedKeys[position] === key) {
        this.removeValueForPosition(position)
      }
    })
  }

  /**
   * Removes anything that affects the requested non-generic key
   */
  removeKey(key: string): void {
    // We don't use getPositionForKey here because we want to be sure to
    // remove for all positions if there are multiple.
    Object.getOwnPropertyNames(this._affectedKeys).forEach((position) => {
      if (this._affectedKeys[position] === key) {
        this.removeValueForPosition(position)
      }
    })
  }

  /**
   * Removes anything that affects any of the non-generic keys in the list
   */
  removeKeys(keys: string[]): void {
    keys.forEach((key) => this.removeKey(key))
  }

  /**
   * Passes all affected keys to a test function, which
   * should return false to remove whatever is affecting that key
   */
  filterGenericKeys(test: (genericKey: string) => boolean): void {
    const checkedKeys = new Set<string>()
    const keysToRemove: string[] = []
    Object.getOwnPropertyNames(this._genericAffectedKeys).forEach((position) => {
      const genericKey = this._genericAffectedKeys[position]
      if (genericKey !== null && !checkedKeys.has(genericKey)) {
        checkedKeys.add(genericKey)
        if (genericKey != null && !test(genericKey)) {
          keysToRemove.push(genericKey)
        }
      }
    })

    keysToRemove.forEach((key) => this.removeGenericKey(key))
  }

  /**
   * Sets the value for every place in the object that affects
   * the requested non-generic key
   */
  setValueForKey(key: string, val: any): void {
    // We don't use getPositionForKey here because we want to be sure to
    // set the value for all positions if there are multiple.
    Object.getOwnPropertyNames(this._affectedKeys).forEach((position) => {
      if (this._affectedKeys[position] === key) {
        this.setValueForPosition(position, val)
      }
    })
  }

  /**
   * Sets the value for every place in the object that affects
   * the requested generic key
   */
  setValueForGenericKey(key: string, val: any): void {
    // We don't use getPositionForKey here because we want to be sure to
    // set the value for all positions if there are multiple.
    Object.getOwnPropertyNames(this._genericAffectedKeys).forEach((position) => {
      if (this._genericAffectedKeys[position] === key) {
        this.setValueForPosition(position, val)
      }
    })
  }

  removeArrayItems(): void {
    removeMarkedArrayItems(this._obj)
    this._reParseObj()
  }

  /**
   * Get the source object, potentially modified by other method calls on this
   * MongoObject instance.
   */
  getObject(): MongoDoc {
    return this._obj
  }

  /**
   * Gets a flat object based on the MongoObject instance.
   * In a flat object, the key is the name of the non-generic affectedKey,
   * with mongo dot notation if necessary, and the value is the value for
   * that key.
   *
   * With `keepArrays: true`, we don't flatten within arrays. Currently
   * MongoDB does not see a key such as `a.0.b` and automatically assume
   * an array. Instead it would create an object with key '0' if there
   * wasn't already an array saved as the value of `a`, which is rarely
   * if ever what we actually want. To avoid this confusion, we
   * set entire arrays.
   */
  getFlatObject({ keepArrays = false }: GetFlatObjectOptions = {}): Record<string, any> {
    const newObj: Record<string, any> = {}
    Object.keys(this._affectedKeys).forEach((position) => {
      const affectedKey = this._affectedKeys[position]
      if (
        typeof affectedKey === 'string' &&
        ((keepArrays &&
          !this._positionsInsideArrays.has(position) &&
          !this._objectPositions.has(position)) ||
          (!keepArrays && !this._parentPositions.has(position)))
      ) {
        Object.defineProperty(newObj, affectedKey, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: this.getValueForPosition(position)
        })
      }
    })
    return newObj
  }

  /**
   * @method MongoObject.affectsKey
   * @param key Key to test
   * @returns True if the non-generic key is affected by this object
   */
  affectsKey(key: string): boolean {
    return this.getPositionForKey(key) !== undefined
  }

  /**
   * @method MongoObject.affectsGenericKey
   * @param key Key to test
   * @returns True if the generic key is affected by this object
   */
  affectsGenericKey(key: string): boolean {
    const positions = Object.getOwnPropertyNames(this._genericAffectedKeys)
    for (let index = 0; index < positions.length; index++) {
      const position = positions[index]
      if (this._genericAffectedKeys[position] === key) return true
    }

    return false
  }

  /**
   * @method MongoObject.affectsGenericKeyImplicit
   * @param key Key to test
   * @returns Like affectsGenericKey, but will return true if a child key is affected
   */
  affectsGenericKeyImplicit(key: string): boolean {
    const positions = Object.getOwnPropertyNames(this._genericAffectedKeys)
    for (let index = 0; index < positions.length; index++) {
      const position = positions[index]
      const affectedKey = this._genericAffectedKeys[position]
      if (affectedKey !== null && genericKeyAffectsOtherGenericKey(key, affectedKey)) return true
    }

    return false
  }

  /* STATIC */

  private static readonly _keyToPosition = keyToPosition

  public static cleanNulls = cleanNulls

  public static expandKey = expandKey

  public static isBasicObject = isBasicObject

  public static makeKeyGeneric = makeKeyGeneric

  public static reportNulls = reportNulls

  /**
   * This is different from MongoObject.prototype.getKeyForPosition in that
   * this method does not depend on the requested position actually being
   * present in any particular MongoObject.
   *
   * @method MongoObject._positionToKey
   * @param position
   * @param [options] The options you would pass to the MongoObject constructor
   * @returns The key that this position in an object would affect.
   */
  static _positionToKey(position: string, options?: MongoObjectOptions): string | null | undefined {
    // XXX Probably a better way to do this, but this is
    // foolproof for now.
    const mDoc = new MongoObject({}, [], options)
    mDoc.setValueForPosition(position, 1) // Value doesn't matter
    return mDoc.getKeyForPosition(position)
  }

  /**
   * @method MongoObject.docToModifier
   * @public
   * @param doc - An object to be converted into a MongoDB modifier
   * @param [options] Options
   * @returns A MongoDB modifier.
   *
   * Converts an object into a modifier by flattening it, putting keys with
   * null, undefined, and empty string values into `modifier.$unset`, and
   * putting the rest of the keys into `modifier.$set`.
   */
  public static docToModifier(
    doc: any,
    { keepArrays = false, keepEmptyStrings = false }: DocToModifierOptions = {}
  ): any {
    // Flatten doc
    const mDoc = new MongoObject(doc)
    let flatDoc = mDoc.getFlatObject({ keepArrays })

    // Get a list of null, undefined, and empty string values so we can unset them instead
    const nulls = reportNulls(flatDoc, keepEmptyStrings)
    flatDoc = cleanNulls(flatDoc, false, keepEmptyStrings)

    const modifier: MongoUpdateDoc = {}
    if (!isEmpty(flatDoc)) modifier.$set = flatDoc
    if (!isEmpty(nulls)) modifier.$unset = nulls
    return modifier
  }

  static objAffectsKey(obj: any, key: string): boolean {
    const mDoc = new MongoObject(obj)
    return mDoc.affectsKey(key)
  }

  /**
   * @param genericKey Generic key
   * @return Array of other generic keys that would be created by this generic key
   */
  static objectsThatGenericKeyWillCreate(genericKey: string): string[] {
    const objs = []

    do {
      const lastDotPosition = genericKey.lastIndexOf('.')
      genericKey = lastDotPosition === -1 ? '' : genericKey.slice(0, lastDotPosition)
      if (genericKey.length > 0 && !genericKey.endsWith('.$')) objs.push(genericKey)
    } while (genericKey.length > 0)

    return objs
  }

  /**
   * Takes a flat object and returns an expanded version of it.
   */
  static expandObj(doc: Record<string, any>): Record<string, any> {
    const newDoc = {}
    Object.keys(doc).forEach((key) => {
      const val = doc[key]
      const subkeys = key.split('.')
      // Prevent prototype pollution
      if (subkeys.some(isUnsafeKeyPiece)) return
      const subkeylen = subkeys.length
      let current: any = newDoc
      for (let i = 0; i < subkeylen; i++) {
        const subkey = subkeys[i]
        const existingValue = Object.hasOwn(current, subkey) ? current[subkey] : undefined
        if (existingValue !== undefined && !isObject(existingValue)) {
          break // Already set for some reason; leave it alone
        }

        if (i === subkeylen - 1) {
          // Last iteration; time to set the value
          current[subkey] = val
        } else {
          // See if the next piece is a number
          const nextPiece = subkeys[i + 1]
          const nextPieceInt = parseInt(nextPiece, 10)
          if (Number.isNaN(nextPieceInt) && !isObject(existingValue)) {
            current[subkey] = {}
          } else if (!Number.isNaN(nextPieceInt) && !Array.isArray(existingValue)) {
            current[subkey] = []
          }
        }

        current = current[subkey]
      }
    })
    return newDoc
  }
}
