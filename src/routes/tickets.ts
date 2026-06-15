import { Hono } from "hono";
import { TicketController } from "../controllers/TicketController.ts";

const tickets = new Hono();

// Get waiting tickets
tickets.get("/waiting", TicketController.getWaiting);

// Get a single ticket
tickets.get("/:id", TicketController.getById);

// Create a new ticket
tickets.post("/", TicketController.create);

export default tickets;
