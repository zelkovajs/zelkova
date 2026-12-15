# @zelkovajs/adapter-gdrive

The Google Drive storage adapter of Zelkova, a framework for AI agent workflows. The
adapter keeps the files of a file context in Google Drive. It uses a shared drive or
the My Drive of a person.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/adapter-gdrive @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. Install the version
of `@zelkovajs/core` in the project.

## Example

Register `GoogleDriveAdapter.configure(config)` in the `adapters` of the application
module. Set exactly one of `sharedDrive` and `myDrive: true`.

```ts
import { GoogleDriveAdapter } from '@zelkovajs/adapter-gdrive';

const adapters = {
  drive: GoogleDriveAdapter.configure({ sharedDrive: 'Reports', rootFolder: 'zelkova', credentials: 'gdrive' }),
};
```

The stored secret `connection.gdrive` holds one of two kinds of JSON:

| `type` | Use |
| --- | --- |
| `service_account` | The JSON key of a service account, for a shared drive |
| `authorized_user` | The OAuth credential of a person, for My Drive or a shared drive |

## The command line login

The command `zelkova-gdrive login` gets the `authorized_user` JSON of a person. Give
it the JSON file of an OAuth client of the type "Desktop app":

    npx @zelkovajs/adapter-gdrive login --client client-secret.json > gdrive-secret.json

The command prints a URL. Open the URL in a browser, sign in, and allow the access.
Then store the content of `gdrive-secret.json` as the secret of the connection.
Then delete `gdrive-secret.json` and `client-secret.json` from your computer. On a
remote computer, add `--manual`.

The page "File contexts" of the Zelkova documentation states the setup and the rules
of the adapter: <https://zelkovajs.com/concepts/file-contexts#the-google-drive-adapter>.

## License

Apache-2.0
