Grimmory is a powerful, self-hosted web application designed to organize and manage your personal book collection with elegance and ease. Build your dream library with an intuitive interface, robust metadata management, and seamless multi-user support.

### Features

- **Personal Library**: Organize your books in a beautiful and intuitive interface.
- **Metadata Management**: Automatically fetch book details and manage metadata.
- **Multi-user Support**: Share your library with others or have private collections.
- **BookDrop**: Automatic import of books by simply dropping files into a folder.
- **Self-hosted**: Keep control of your data by hosting it yourself.

### Security

All traffic passes a web application firewall (Coraza with the OWASP Core Rule Set). It only lets through the API requests that this Grimmory version documents, or that its web client is known to send. Everything else is denied with status 403.

- **Create the admin account right after the installation**, before you expose the app. Until then, anyone who can reach it can create that account.
- Some Kobo device sync and Komga client requests are denied, because Grimmory only documents them as wildcards.
- Uploads are limited to 1 GB per request.
- If something is denied by mistake, the log of the `caddy` container shows the address and the `rule_id`.
