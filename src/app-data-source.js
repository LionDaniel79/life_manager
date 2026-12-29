import { createReadCache } from './async-control.js';
import { normalizeGoalType } from './goal-domain.js';
import { createLifeRepository } from './life/repository.js';

function plainEntry(doc) {
  const data = doc.data();
  const createdAt = data.createdAt?.toMillis?.()
    ?? (Number(data.localCreatedAt || 0) || Date.now());
  return { id: doc.id, ...data, createdAt };
}

const plainDocument = (doc) => ({ id: doc.id, ...doc.data() });

const sources = new WeakMap();

export function createAppDataSource({ firebase, db, readTimeoutMs = 8000 }) {
  if (!firebase || !db) throw new Error('Firestore data source dependencies are required.');

  if (sources.has(db)) return sources.get(db);
  const reads = createReadCache({ timeoutMs: readTimeoutMs });
  const getDocs = (ref) => (firebase.getDocsFromServer || firebase.getDocs)(ref);

  const userCollection = (userId, name) => firebase.collection(db, 'users', userId, name);
  const userDocument = (userId, collectionName, id) => firebase.doc(db, 'users', userId, collectionName, id);

  const source = {
    ...createLifeRepository({ firebase, db }),
    invalidate(userId, scope = '') { reads.invalidate(`${userId}:${scope}`); },
    async loadUserData(userId) {
      return reads.read(`${userId}:user`, async () => {
      const [categorySnapshot, archivedSnapshot, entrySnapshot] = await Promise.all([
        getDocs(firebase.query(userCollection(userId, 'categories'), firebase.orderBy('order'))),
        getDocs(userCollection(userId, 'archivedCategories')),
        getDocs(firebase.query(userCollection(userId, 'entries'), firebase.orderBy('date', 'desc'))),
      ]);
      return {
        categories: categorySnapshot.docs.map(plainDocument),
        archivedCategories: archivedSnapshot.docs.map(plainDocument),
        entries: entrySnapshot.docs.map(plainEntry),
      };
      });
    },

    async loadTimeBudgetData(userId) {
      return reads.read(`${userId}:budgets`, async () => {
      const [weeklySnapshot, dailySnapshot] = await Promise.all([
        getDocs(userCollection(userId, 'weeklyBudgets')),
        getDocs(userCollection(userId, 'dailyBudgets')),
      ]);
      return {
        weeklyBudgets: weeklySnapshot.docs.map(plainDocument),
        dailyBudgets: dailySnapshot.docs.map(plainDocument),
      };
      });
    },

    async loadBudgetPresets(userId) {
      return reads.read(`${userId}:budget-presets`, async () => {
        const snapshot = await getDocs(userCollection(userId, 'budgetPresets'));
        return Object.fromEntries(snapshot.docs.map((doc) => [doc.id, doc.data()]));
      });
    },

    async saveBudgetPreset(userId, mode, slot, preset) {
      await firebase.setDoc(userDocument(userId, 'budgetPresets', `${mode}-${slot}`), {
        ...preset,
        updatedAt: firebase.serverTimestamp(),
      });
      reads.invalidate(`${userId}:budget-presets`);
    },

    async ensureCurrentWeekBudget(userId, snapshot) {
      await firebase.setDoc(
        userDocument(userId, 'weeklyBudgets', snapshot.weekStart),
        { ...snapshot, updatedAt: firebase.serverTimestamp() },
        { merge: true },
      );
    },

    async saveDailyBudgetSnapshot(userId, date, snapshot) {
      await firebase.setDoc(
        userDocument(userId, 'dailyBudgets', date),
        { date, ...snapshot, updatedAt: firebase.serverTimestamp() },
        { merge: true },
      );
    },

    async saveDailyBudget(userId, date, overrides) {
      const ref = userDocument(userId, 'dailyBudgets', date);
      if (Object.keys(overrides).length) {
        await firebase.setDoc(ref, {
          date,
          overrides,
          userModified: true,
          defaultSourceVersion: 'previous-results-v3',
          updatedAt: firebase.serverTimestamp(),
        });
      } else {
        await firebase.deleteDoc(ref);
      }
    },

    async saveWeeklyBudget(userId, snapshot) {
      await firebase.setDoc(
        userDocument(userId, 'weeklyBudgets', snapshot.weekStart),
        {
          ...snapshot,
          userModified: true,
          defaultSourceVersion: 'previous-results-v3',
          updatedAt: firebase.serverTimestamp(),
        },
        { merge: true },
      );
    },

    async saveCategory(userId, { id, payload }) {
      const collectionRef = userCollection(userId, 'categories');
      if (id) {
        await firebase.setDoc(firebase.doc(collectionRef, id), payload, { merge: true });
        return id;
      }
      const created = await firebase.addDoc(collectionRef, payload);
      return created.id;
    },

    async saveCategoryOrder(userId, orderedCategoryIds = []) {
      if (!orderedCategoryIds.length) return;
      const batch = firebase.writeBatch(db);
      orderedCategoryIds.forEach((categoryId, index) => {
        batch.set(
          userDocument(userId, 'categories', categoryId),
          { order: index + 1 },
          { merge: true },
        );
      });
      await batch.commit();
    },

    async archiveCategory(userId, categoryId) {
      const activeRef = userDocument(userId, 'categories', categoryId);
      const snapshot = await firebase.getDoc(activeRef);
      if (!snapshot.exists()) throw new Error('보관할 대분류를 찾을 수 없습니다.');
      const batch = firebase.writeBatch(db);
      batch.set(userDocument(userId, 'archivedCategories', categoryId), {
        ...snapshot.data(),
        archivedAt: firebase.serverTimestamp(),
      });
      batch.delete(activeRef);
      await batch.commit();
    },

    async restoreCategory(userId, categoryId) {
      const archivedRef = userDocument(userId, 'archivedCategories', categoryId);
      const snapshot = await firebase.getDoc(archivedRef);
      if (!snapshot.exists()) throw new Error('복원할 대분류를 찾을 수 없습니다.');
      const data = snapshot.data();
      const { archivedAt, ...activeData } = data;
      const batch = firebase.writeBatch(db);
      batch.set(userDocument(userId, 'categories', categoryId), {
        ...activeData,
        goalType: normalizeGoalType(data.goalType),
        ...(data.createdDate !== undefined ? { createdDate: data.createdDate } : {}),
      }, { merge: true });
      batch.delete(archivedRef);
      await batch.commit();
    },

    async deleteCategory(userId, categoryId) {
      await firebase.deleteDoc(userDocument(userId, 'categories', categoryId));
    },

    async deleteEntry(userId, entryId) {
      await firebase.deleteDoc(userDocument(userId, 'entries', entryId));
    },
  };
  // A confirmed mutation invalidates every shared reader, including timer data.
  for (const name of Object.keys(source).filter((name) => /^(save|ensure|archive|restore|delete)/.test(name))) {
    const write = source[name];
    source[name] = async (userId, ...args) => {
      const result = await write(userId, ...args);
      source.invalidate(userId);
      return result;
    };
  }
  sources.set(db, source);
  return source;
}
