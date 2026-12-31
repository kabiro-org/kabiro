import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { createKnowledgePages } from "./page-operations";
import {
  createKnowledgeRepository,
  type KnowledgeDatabase,
  type RepositoryReader,
} from "./repository-source";

export function createKnowledgeController(
  database: KnowledgeDatabase,
  repositoryReader: RepositoryReader,
) {
  const repository = createKnowledgeRepository(database, repositoryReader);
  const pages = createKnowledgePages(database, repository);

  return {
    codePaths: repository.codePaths,
    codeGrep: repository.codeGrep,
    code: repository.code,
    documents: repository.documents,
    document: repository.document,
    ...pages,
    async searchForUser(userID: string, projectID: string, query: string) {
      await projectAuthorityIn(database.db, userID, projectID);
      return { results: await pages.search(projectID, query, userID) };
    },
    async documentsForUser(userID: string, projectID: string) {
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return repository.documents(projectID);
    },
    async documentForUser(userID: string, projectID: string, path: string) {
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return repository.document(projectID, path);
    },
  };
}
