export function createMemoryPort() {
  const items = new Map();
  const calls = [];
  const compoundKey = (tableName, pk) => tableName + "\u0000" + pk;
  const conditionalFailure = () => Object.assign(new Error("condition failed"), {
    name: "ConditionalCheckFailedException",
  });

  async function execute(operation, input) {
    calls.push(structuredClone({ input, operation }));
    if (operation === "TransactWriteItems") {
      const [first, second] = input.TransactItems;
      if (first.Delete) {
        const remove = first.Delete;
        const insert = second.Put;
        const key = compoundKey(remove.TableName, remove.Key.pk);
        const nextKey = compoundKey(insert.TableName, insert.Item.pk);
        const item = items.get(key);
        const values = remove.ExpressionAttributeValues;
        if (!item || items.has(nextKey) || item.userId !== values[":user"] || item.sessionVersion !== values[":version"]
          || item.createdAt !== values[":created"] || item.csrfTokenHash !== values[":csrf"]
          || item.cognitoSubjectHash !== values[":subject"] || item.absoluteExpiresAt !== values[":absolute"]
          || item.idleExpiresAt < values[":idle"]) {
          throw Object.assign(new Error("transaction condition failed"), { name: "TransactionCanceledException" });
        }
        items.delete(key);
        items.set(nextKey, structuredClone(insert.Item));
        return {};
      }
      const [{ Put: account }, { Put: mapping }, { Update: consume }] = input.TransactItems;
      const accountKey = compoundKey(account.TableName, account.Item.pk);
      const mappingKey = compoundKey(mapping.TableName, mapping.Item.pk);
      const invitation = items.get(compoundKey(consume.TableName, consume.Key.pk));
      const values = consume.ExpressionAttributeValues;
      if (items.has(accountKey) || items.has(mappingKey) || !invitation
        || invitation.itemType !== values[":type"] || invitation.contractVersion !== values[":version"]
        || invitation.invitationId !== values[":id"] || invitation.emailHash !== values[":email"]
        || invitation.status !== values[":pending"] || invitation.createdAt !== values[":issued"]
        || invitation.expiresAt !== values[":expiry"] || invitation.createdAt > values[":now"] || invitation.expiresAt <= values[":now"]) {
        throw Object.assign(new Error("transaction condition failed"), { name: "TransactionCanceledException" });
      }
      items.set(accountKey, structuredClone(account.Item));
      items.set(mappingKey, structuredClone(mapping.Item));
      invitation.status = values[":consumed"];
      invitation.consumedAt = values[":now"];
      invitation.consumedBy = values[":user"];
      return {};
    }
    const key = compoundKey(input.TableName, input.Key?.pk ?? input.Item?.pk);
    const item = items.get(key);
    if (operation === "PutItem") {
      const values = input.ExpressionAttributeValues;
      if (values?.[":oldIdle"]) {
        if (!item || item.userId !== values[":user"] || item.sessionVersion !== values[":version"]
          || item.createdAt !== values[":created"] || item.absoluteExpiresAt !== values[":absolute"]
          || item.idleExpiresAt !== values[":oldIdle"] || item.idleExpiresAt <= values[":now"]
          || item.tokenRefresh !== values[":refresh"]) throw conditionalFailure();
      } else if (item) {
        throw conditionalFailure();
      }
      items.set(key, structuredClone(input.Item));
      return {};
    }
    if (operation === "GetItem") {
      return item === undefined ? {} : { Item: structuredClone(item) };
    }
    if (operation === "DeleteItem") {
      const values = input.ExpressionAttributeValues;
      if (input.ConditionExpression && (!item || item.userId !== values[":user"]
        || item.sessionVersion !== values[":version"] || item.createdAt !== values[":created"]
        || item.csrfTokenHash !== values[":csrf"] || item.idleExpiresAt <= values[":now"]
        || item.absoluteExpiresAt <= values[":now"])) throw conditionalFailure();
      items.delete(key);
      return {};
    }
    if (operation === "UpdateItem") {
      const values = input.ExpressionAttributeValues;
      if (input.UpdateExpression === "SET #version = #version + :one") {
        if (!item || item.itemType !== values[":account"] || item.userId !== values[":user"]
          || item.status !== values[":active"] || item.sessionVersion !== values[":expected"]) throw conditionalFailure();
        item.sessionVersion += values[":one"];
        return {};
      }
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
