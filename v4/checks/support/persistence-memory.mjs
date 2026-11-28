export function createMemoryPort() {
  const items = new Map();
  const calls = [];
  const compoundKey = (tableName, pk) => tableName + "\u0000" + pk;
  const conditionalFailure = () => Object.assign(new Error("condition failed"), {
    name: "ConditionalCheckFailedException",
  });

  async function execute(operation, input) {
    calls.push(structuredClone({ input, operation }));
    const key = compoundKey(input.TableName, input.Key?.pk ?? input.Item?.pk);
    if (operation === "PutItem") {
      if (items.has(key)) throw conditionalFailure();
      items.set(key, structuredClone(input.Item));
      return {};
    }
    const item = items.get(key);
    if (operation === "GetItem") {
      return item === undefined ? {} : { Item: structuredClone(item) };
    }
    if (operation === "DeleteItem") {
      items.delete(key);
      return {};
    }
    if (operation === "UpdateItem") {
      const values = input.ExpressionAttributeValues;
      if (!item || item.status !== values[":pending"] || item.expiresAt <= values[":now"]
        || item.createdAt > values[":now"] || item.browserBindingHash !== values[":binding"]) {
        throw conditionalFailure();
      }
      const old = structuredClone(item);
      item.status = values[":used"];
      item.usedAt = values[":usedAt"];
      delete item.pkceVerifier;
      return { Attributes: old };
    }
    throw new Error("Unsupported simulated operation: " + operation);
  }

  return { calls, items, execute };
}
