export function createMemoryPort() {
  const items = new Map();
  const calls = [];
  const compoundKey = (tableName, pk, sk) => tableName + "\u0000" + pk + (sk === undefined ? "" : "\u0000" + sk);
  const conditionalFailure = () => Object.assign(new Error("condition failed"), {
    name: "ConditionalCheckFailedException",
  });

  function matchesEntityRevision(item, values) {
    return !!item && item.itemType === values[":type"] && item.contractVersion === values[":version"]
      && item.entityRevision === values[":entityRevision"];
  }

  function matchesEntityDelete(item, values) {
    return matchesEntityRevision(item, values)
      && (!Object.hasOwn(values, ":isDefault") || item.isDefault === values[":isDefault"]);
  }

  function libraryPutAllowed(put, item) {
    const values = put.ExpressionAttributeValues;
    if (put.ConditionExpression === "attribute_not_exists(#pk)") return item === undefined;
    if (values && Object.hasOwn(values, ":entityRevision")) {
      return matchesEntityRevision(item, values);
    }
    if (values && Object.hasOwn(values, ":priorClaim")) {
      return !item || (item.itemType === values[":type"] && item.contractVersion === values[":version"]
        && item.claimId === values[":priorClaim"] && item.expiresAt === values[":priorExpiry"] && item.expiresAt <= values[":now"]);
    }
    if (values?.[":pending"] === "IN_PROGRESS") {
      return !!item && item.itemType === values[":type"] && item.contractVersion === values[":version"]
        && item.fingerprintVersion === values[":fingerprintVersion"] && item.fingerprint === values[":fingerprint"]
        && item.claimId === values[":claim"] && item.state === values[":pending"] && item.createdAt === values[":created"]
        && item.expiresAt === values[":expires"] && item.expiresAt > values[":now"];
    }
    throw new Error("Unsupported simulated Library put condition.");
  }

  function matchesLibraryControl(item, values) {
    return !!item && item.itemType === values[":control"] && item.contractVersion === values[":version"]
      && item.activeGeneration === values[":generation"] && item.libraryRevision === values[":revision"];
  }

  function matchesWriterFence(item, values) {
    const fence = item?.activeOperation;
    return matchesLibraryControl(item, values) && !!fence
      && fence.sourceGeneration === values[":generation"] && fence.sourceLibraryRevision === values[":revision"]
      && fence.operationId === values[":operation"] && fence.attemptId === values[":attempt"];
  }

  function matchesLiveWriterFence(item, values) {
    return matchesWriterFence(item, values) && item.activeOperation.expiresAt > values[":now"];
  }

  function matchesStagedGeneration(item, values) {
    return !!item && item.itemType === values[":type"] && item.contractVersion === values[":version"]
      && item.generationId === values[":generation"] && item.operationId === values[":operation"]
      && item.attemptId === values[":attempt"] && item.activation === undefined;
  }

  function fenceAvailable(item, at) {
    return item.activeOperation === undefined || item.activeOperation?.expiresAt <= at;
  }

  function checkTransaction(allowed) {
    if (allowed.includes(false)) {
      throw Object.assign(new Error("transaction condition failed"), {
        name: "TransactionCanceledException",
        CancellationReasons: allowed.map(matches => ({ Code: matches ? "None" : "ConditionalCheckFailed" })),
      });
    }
  }

  async function execute(operation, input) {
    calls.push(structuredClone({ input, operation }));
    if (operation === "Query") {
      const { ":pk": pk, ":prefix": prefix } = input.ExpressionAttributeValues;
      const lower = input.ExclusiveStartKey?.sk;
      const partition = compoundKey(input.TableName, pk);
      const matches = [...items.entries()]
        .filter(([key, row]) => key.startsWith(partition + "\u0000") && row.sk.startsWith(prefix) && (lower === undefined || row.sk > lower))
        .map(([, row]) => row)
        .sort((a, b) => a.sk < b.sk ? -1 : 1);
      const page = matches.slice(0, input.Limit);
      return { Items: structuredClone(page),
        ...(page.length < matches.length && { LastEvaluatedKey: { pk, sk: page.at(-1).sk } }),
      };
    }
    if (operation === "TransactWriteItems") {
      if (input.TransactItems.length > 100) {
        throw Object.assign(new Error("Transaction exceeds DynamoDB 100-item limit."), { name: "ValidationException" });
      }
      const [first, second] = input.TransactItems;
      if (second?.Update?.UpdateExpression === "SET #readyAt = if_not_exists(#readyAt, :now)") {
        const check = first.ConditionCheck;
        const control = items.get(compoundKey(check.TableName, check.Key.pk, check.Key.sk));
        const { TableName, Key, ExpressionAttributeValues: values } = second.Update;
        const generation = items.get(compoundKey(TableName, Key.pk, Key.sk));
        checkTransaction([matchesLiveWriterFence(control, check.ExpressionAttributeValues),
          matchesStagedGeneration(generation, values) && generation.createdAt <= values[":now"]]);
        if (generation.readyAt === undefined) generation.readyAt = values[":now"];
        return {};
      }
      if (second?.Update?.UpdateExpression === "SET #activation = :activation") {
        const controlUpdate = first.Update;
        const control = items.get(compoundKey(controlUpdate.TableName, controlUpdate.Key.pk, controlUpdate.Key.sk));
        const { TableName, Key, ExpressionAttributeValues: values } = second.Update;
        const generation = items.get(compoundKey(TableName, Key.pk, Key.sk));
        checkTransaction([matchesLiveWriterFence(control, controlUpdate.ExpressionAttributeValues),
          matchesStagedGeneration(generation, values) && generation.readyAt <= values[":now"]]);
        control.activeGeneration = controlUpdate.ExpressionAttributeValues[":nextGeneration"];
        control.libraryRevision = controlUpdate.ExpressionAttributeValues[":nextRevision"];
        delete control.activeOperation;
        generation.activation = structuredClone(values[":activation"]);
        return {};
      }
      const update = first.Update ?? second.Update;
      if (update?.UpdateExpression === "SET #revision = #revision + :one REMOVE #fence") {
        const { TableName, Key, ExpressionAttributeValues: values } = update;
        const control = items.get(compoundKey(TableName, Key.pk, Key.sk));
        const settlement = first.Put;
        const settlementKey = settlement && compoundKey(settlement.TableName, settlement.Item.pk, settlement.Item.sk);
        const entityOps = input.TransactItems.slice(settlement ? 2 : 1);
        const resolved = entityOps.map(({ Put: put, Delete: remove }) => {
          const { pk, sk } = put?.Item ?? remove.Key;
          const entityKey = compoundKey((put ?? remove).TableName, pk, sk);
          const entity = items.get(entityKey);
          const ok = put ? libraryPutAllowed(put, entity) : matchesEntityDelete(entity, remove.ExpressionAttributeValues);
          return { put, remove, entityKey, ok };
        });
        const allowed = [
          ...(settlement ? [libraryPutAllowed(settlement, items.get(settlementKey))] : []),
          matchesLibraryControl(control, values) && fenceAvailable(control, values[":now"]),
          ...resolved.map(entry => entry.ok),
        ];
        checkTransaction(allowed);
        control.libraryRevision += values[":one"];
        delete control.activeOperation;
        for (const { put, entityKey } of resolved) {
          if (put) items.set(entityKey, structuredClone(put.Item));
          else items.delete(entityKey);
        }
        if (settlement) items.set(settlementKey, structuredClone(settlement.Item));
        return {};
      }
      if (first?.ConditionCheck?.Key.sk === "CONTROL" && second?.Put?.Item?.itemType === "LibraryGeneration") {
        const { TableName, Key, ExpressionAttributeValues: values } = first.ConditionCheck;
        const control = items.get(compoundKey(TableName, Key.pk, Key.sk));
        const put = second.Put;
        const key = compoundKey(put.TableName, put.Item.pk, put.Item.sk);
        const allowed = [matchesLiveWriterFence(control, values),
          libraryPutAllowed(put, items.get(key))];
        checkTransaction(allowed);
        items.set(key, structuredClone(put.Item));
        return {};
      }
      if (first?.Put?.Item?.itemType === "LibraryControl"
        || (first?.Put?.Item?.itemType === "Idempotency" && second?.Put?.Item?.itemType === "IdempotencyProof")) {
        const puts = input.TransactItems.map(({ Put }) => Put);
        const keys = puts.map(({ TableName, Item }) => compoundKey(TableName, Item.pk, Item.sk));
        const allowed = puts.map((put, index) => libraryPutAllowed(put, items.get(keys[index])));
        checkTransaction(allowed);
        puts.forEach((put, index) => items.set(keys[index], structuredClone(put.Item)));
        return {};
      }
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
    const lookup = input.Key ?? input.Item;
    const key = compoundKey(input.TableName, lookup.pk, lookup.sk);
    const item = items.get(key);
    if (operation === "PutItem") {
      const values = input.ExpressionAttributeValues;
      if (input.Item.sk !== undefined) {
        if (!libraryPutAllowed(input, item)) throw conditionalFailure();
      } else if (values?.[":oldIdle"]) {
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
      if (input.Key.sk === "CONTROL") {
        if (input.UpdateExpression === "SET #fence = :fence") {
          if (!matchesLibraryControl(item, values) || !fenceAvailable(item, values[":now"])) throw conditionalFailure();
          item.activeOperation = structuredClone(values[":fence"]);
          return {};
        }
        if (!matchesWriterFence(item, values)) throw conditionalFailure();
        if (input.UpdateExpression === "SET #fence.#expiry = :nextExpiry") {
          const expiresAt = item.activeOperation.expiresAt;
          if (expiresAt <= values[":now"] || expiresAt !== values[":observedExpiry"]
            || expiresAt > values[":nextExpiry"]) throw conditionalFailure();
          item.activeOperation.expiresAt = values[":nextExpiry"];
          return {};
        }
        if (input.UpdateExpression === "REMOVE #fence") {
          delete item.activeOperation;
          return {};
        }
        throw new Error("Unsupported simulated Library CONTROL update.");
      }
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
