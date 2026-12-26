# E-commerce API

The back end for an online shop, built with Node.js, Express and MongoDB. It has separate routes for customers, moderators (sellers) and admins. **Work in progress.**

Front end: [Eccmmerce-FrontEnd](https://github.com/vss021/Eccmmerce-FrontEnd) (not connected yet)

## What it covers

- **Customers:** sign up, log in, profile, likes, cart and orders
- **Moderators:** manage their own products and see their orders, earnings and refunds
- **Admins:** manage users, products and orders, and see site statistics
- Passwords hashed with bcrypt, and login tokens (JWT) kept in an httpOnly cookie

## Run it

You need Node.js and a MongoDB database.

```bash
npm install
```

Create a `.env` file:

```
MOGO_URL=your_mongodb_connection_string
JWT_SECRET_KEY=a_long_random_string
JWT_EXPIRES=7
PORT=4000
```

`MOGO_URL` is spelled this way in the code. `JWT_EXPIRES` is a number of days.

```bash
npm run dev
```

The API runs at http://localhost:4000. Use `npm start` to run it without auto-restart.

## Endpoints

### Accounts: `/api/v1/auth`

| Method | Path | Purpose | Login needed |
| --- | --- | --- | --- |
| POST | `/signup` | Create an account | No |
| POST | `/signin` | Log in | No |
| GET | `/logout` | Log out | Yes |
| GET | `/getuser` | Get your details | Yes |
| POST | `/update` | Update your profile | Yes |

Sign up:

```json
{ "email": "user@example.com", "password": "secret123", "phone": "1234567890" }
```

Log in:

```json
{ "email": "user@example.com", "password": "secret123" }
```

Both return `success`, `message`, `user` and `token`, and set the login cookie.

### Likes and cart: `/api/v1/cart` (customer login)

| Method | Path | Purpose |
| --- | --- | --- |
| PUT | `/add-like/:id` | Like a product |
| PUT | `/add-cart/:id` | Add to cart |
| PUT | `/update-item/:id` | Change quantity |
| PUT | `/remove-item/:id` | Remove from cart |

### Orders: `/api/v1/order` (customer login)

| Method | Path | Purpose |
| --- | --- | --- |
| PUT | `/user` | Place an order |
| GET | `/get/:id` | Get your orders |
| GET | `/get/all/:id` | Get order details |
| PUT | `/cancle/:id` | Cancel an order |

### Moderator: `/api/v1/moderator` (moderator login)

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/add-product` | Add a product |
| GET | `/get-all-product` | List your products |
| GET | `/get-one/:id` | Get one product |
| PUT | `/update/:id` | Update a product |
| DELETE | `/delete/:id` | Delete a product |
| GET | `/get-all` | Orders for your products |
| GET | `/monitor` | Earnings and refunds |
| PUT | `/monitor` | Update an order item's status |

### Admin: `/api/v1/admin` (admin login)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/users` | List users |
| PUT | `/users/:id` | Change a user's role |
| DELETE | `/user/:id` | Delete a user |
| GET | `/orders` | List all orders |
| GET | `/products` | List all products |
| GET | `/product/:productId` | Get one product |
| POST | `/product/add` | Add a product |
| PUT | `/product/update` | Update a product |
| DELETE | `/product/:productId` | Delete a product |
| GET | `/start` | Site statistics |

## Data models

| Model | What it stores |
| --- | --- |
| User | Email, hashed password, phone, name, address, role and status |
| Product | Name, brand, categories, price, discount, stock, images and reviews |
| Order | Customer, items, total, address, payment status and order status |
| Cart | Products and quantities for a user |
| Like | Products a user likes |
| Login history | Time, IP address and device of each login (not used yet) |

The final price of a product is worked out from its price and discount.

## Not finished yet

- `PUT /api/v1/admin/order/:orderId/status` returns the order list instead of changing the status
- Image upload to Cloudinary has code but isn't set up
- Errors use Express's default error page instead of JSON

## Structure

```
server.js       Starts the server
app.js          Express setup and routes
routes/         API paths
controllers/    Request handling
models/         Database models
middlewares/    Login and role checks, error class
utils/          Login token and image upload helpers
DBConnection/   MongoDB connection
```
