import { Hono } from "hono";
import { TicketController } from "../controllers/TicketController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";

const tickets = new Hono();

// tickets.use(authMiddleware)

// Get waiting tickets
tickets.get("/waiting", authMiddleware, TicketController.getWaiting);

// Get a single ticket
tickets.get("/:id", TicketController.getById);

// Create a new ticket
tickets.post("/", TicketController.create);

export default tickets;
